// 共用 helper:呼叫台彩 API、合併資料、寫檔

import fs from 'node:fs/promises';
import path from 'node:path';

export interface Draw {
  drawTerm: string;
  drawDate: string;
  numbers: number[];
  secondZone?: number[];
}

const API_BASE = 'https://api.taiwanlottery.com/TLCAPIWeB/Lottery';

// 台彩 API 月份格式 yyyy-MM
function ymList(monthsBack: number): string[] {
  const list: string[] = [];
  const now = new Date();
  for (let i = 0; i < monthsBack; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    list.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return list;
}

interface ApiEnvelope<T> {
  rtCode: number;
  rtMsg: string | null;
  content: { totalSize: number } & T;
}

// 不帶瀏覽器 header 時,台彩 WAF 會擋掉部分機房 IP (例如 GitHub Actions runner)
const HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Origin: 'https://www.taiwanlottery.com',
  Referer: 'https://www.taiwanlottery.com/',
};

async function callApi<T>(endpoint: string, month: string): Promise<T> {
  const url = `${API_BASE}/${endpoint}?period&month=${month}&pageSize=31`;
  let lastErr: Error | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      let json: ApiEnvelope<T>;
      try {
        json = JSON.parse(body);
      } catch {
        throw new Error(`回應不是 JSON: ${body.slice(0, 200)}`);
      }
      if (json.rtCode !== 0 || !json.content) {
        throw new Error(`rtCode=${json.rtCode}: ${json.rtMsg}`);
      }
      return json.content;
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  const cause = (lastErr as (Error & { cause?: Error }) | undefined)?.cause;
  throw new Error(`${url} → ${lastErr?.message}${cause ? ` (${cause.message})` : ''}`);
}

// 逐月抓取;本月和上月都失敗 (代表 API 整個掛了/被擋) 就直接丟錯,
// 不要再默默成功,否則 workflow 會綠燈但資料停在舊的
async function fetchMonths(
  label: string,
  monthsBack: number,
  fetchMonth: (month: string) => Promise<Draw[]>
): Promise<Draw[]> {
  const months = ymList(monthsBack);
  const all: Draw[] = [];
  const failed: string[] = [];
  for (const m of months) {
    try {
      const list = await fetchMonth(m);
      all.push(...list);
      console.log(`  ✓ ${label} ${m}: ${list.length} 期`);
    } catch (e) {
      failed.push(m);
      console.error(`  ✗ ${label} ${m}: ${(e as Error).message}`);
      // 在 GitHub Actions 上輸出成 annotation,不用登入也能在 run 頁面看到真正的錯誤
      if (process.env.GITHUB_ACTIONS && m === months[0]) {
        console.log(`::error title=${label} ${m}::${(e as Error).message}`.replace(/\r?\n/g, ' '));
      }
    }
  }
  const recent = months.slice(0, 2);
  if (recent.every((m) => failed.includes(m))) {
    throw new Error(`[${label}] 最近月份 (${recent.join(', ')}) 全部抓取失敗,中止更新`);
  }
  return all;
}

// ISO 日期擷取 yyyy-mm-dd
const toIsoDate = (s: string) => s.slice(0, 10);

export function fetch539(monthsBack: number): Promise<Draw[]> {
  return fetchMonths('539', monthsBack, async (m) => {
    const c = await callApi<{
      daily539Res?: Array<{ period: number; lotteryDate: string; drawNumberSize: number[] }>;
    }>('Daily539Result', m);
    return (c.daily539Res ?? []).map((d) => ({
      drawTerm: String(d.period),
      drawDate: toIsoDate(d.lotteryDate),
      numbers: [...d.drawNumberSize].sort((a, b) => a - b),
    }));
  });
}

export function fetchLotto649(monthsBack: number): Promise<Draw[]> {
  return fetchMonths('lotto649', monthsBack, async (m) => {
    const c = await callApi<{
      lotto649Res?: Array<{ period: number; lotteryDate: string; drawNumberSize: number[] }>;
    }>('Lotto649Result', m);
    // drawNumberSize: 前 6 個是主號,第 7 個是特別號
    return (c.lotto649Res ?? []).map((d) => ({
      drawTerm: String(d.period),
      drawDate: toIsoDate(d.lotteryDate),
      numbers: d.drawNumberSize.slice(0, 6).sort((a, b) => a - b),
      secondZone: [d.drawNumberSize[6]],
    }));
  });
}

export function fetchSuperLotto(monthsBack: number): Promise<Draw[]> {
  return fetchMonths('superlotto', monthsBack, async (m) => {
    const c = await callApi<{
      superLotto638Res?: Array<{ period: number; lotteryDate: string; drawNumberSize: number[] }>;
    }>('SuperLotto638Result', m);
    return (c.superLotto638Res ?? []).map((d) => ({
      drawTerm: String(d.period),
      drawDate: toIsoDate(d.lotteryDate),
      numbers: d.drawNumberSize.slice(0, 6).sort((a, b) => a - b),
      secondZone: d.drawNumberSize.slice(6),
    }));
  });
}

export async function readExisting(filePath: string): Promise<Draw[]> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
}

export function mergeDraws(existing: Draw[], fresh: Draw[]): Draw[] {
  const map = new Map<string, Draw>();
  // 新的覆蓋舊的 (萬一資料修正)
  [...existing, ...fresh].forEach((d) => map.set(d.drawTerm, d));
  return Array.from(map.values()).sort((a, b) => b.drawDate.localeCompare(a.drawDate));
}

export async function writeDraws(filePath: string, draws: Draw[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(draws, null, 2), 'utf8');
}

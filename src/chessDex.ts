/**
 * 棋子图鉴（ADR-0089）的纯内核：把 `autochess_chesses.json` 的棋子按干员分组、翻成中文，
 * 并拆卫戍特质的时机标记。组件只负责画，口径都在这里，`scripts/verify_hud.mjs` 会对拍。
 */
import type { CharChess, ChessStatus } from "@kit/dataTypes";
import { isCoreBondId } from "@kit/bondModel";

/** 等阶罗马数字（棋子 id 里的 1~6 段）；越界退回阿拉伯数字 */
export const TIER_ROMAN = ["", "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ", "Ⅴ", "Ⅵ"] as const;

export function tierText(tier: number): string {
  return TIER_ROMAN[tier] ?? String(tier);
}

/** 初始 / 精锐（`isGolden`） */
export function stateText(golden: boolean): string {
  return golden ? "精锐" : "初始";
}

/** `PHASE_0/1/2` → 精英 0/1/2 */
export function phaseText(evolvePhase: string): string {
  if (evolvePhase === "PHASE_2") return "精英2";
  if (evolvePhase === "PHASE_1") return "精英1";
  return "精英0";
}

/** 一枚棋子的练度一行：`精英2 · Lv55 · R7 · 模组1`（技能 8+ 写成「专N」） */
export function statusText(status: ChessStatus): string {
  const skill = status.skillLevel > 7 ? `专${status.skillLevel - 7}` : `R${status.skillLevel}`;
  const equip = status.equipLevel > 0 ? ` · 模组${status.equipLevel}` : "";
  return `${phaseText(status.evolvePhase)} · Lv${status.charLevel} · ${skill}${equip}`;
}

/**
 * 额外加成四档（口径同 arknights_actool 的 `chessModel.ts::BONUS_TIERS`）：
 * 由博士自己持有的同名干员的养成状态决定，本季是攻 / 防 / 血的百分比。
 */
export interface BonusTier {
  tier: number;
  label: string;
  atk: number;
  def: number;
  hp: number;
}

export const BONUS_TIERS: BonusTier[] = [
  { tier: 0, label: "无加成", atk: 0, def: 0, hp: 0 },
  { tier: 1, label: "精一1级", atk: 5, def: 5, hp: 0 },
  { tier: 2, label: "精二1级", atk: 10, def: 5, hp: 5 },
  { tier: 3, label: "精二60级", atk: 10, def: 10, hp: 10 },
];

export function bonusTierOf(tier: number): BonusTier {
  return BONUS_TIERS[tier] ?? BONUS_TIERS[0];
}

/** 一个干员在本季的全部棋子（同一干员最多两个等阶 × 初始 / 精锐） */export interface ChessCharRow {
  charId: string;
  charName: string;
  pieces: CharChess[];
  /** 有棋子的等阶（升序）；筛选与页签都按它 */
  tiers: number[];
}

/**
 * 按干员分组。**跳过自选（DIY）棋子**：没有 `charId` / 名字 / 头像，跟干员棋子摆在一起只会
 * 多出 24 个「？」格；装置 / 法术棋子（`trapChesses`）也不在图鉴里（没有干员面板）。
 */
export function groupChess(all: readonly CharChess[]): ChessCharRow[] {
  const map = new Map<string, ChessCharRow>();
  for (const c of all) {
    if (!c.charId || !c.charName) continue;
    const row = map.get(c.charId) ?? { charId: c.charId, charName: c.charName, pieces: [], tiers: [] };
    row.pieces.push(c);
    map.set(c.charId, row);
  }
  for (const row of map.values()) {
    row.pieces.sort((a, b) => a.tier - b.tier || Number(a.isGolden) - Number(b.isGolden));
    row.tiers = [...new Set(row.pieces.map((p) => p.tier))].sort((a, b) => a - b);
  }
  return [...map.values()].sort(
    (a, b) => a.tiers[0] - b.tiers[0] || a.charName.localeCompare(b.charName, "zh"),
  );
}

/**
 * 棋子图鉴的筛选条件（用户 2026-12-06）：等阶 / 核心盟约 / 附加盟约。
 *
 * 口径：
 *   · **组内多选 = 交集**（要同时具备），**组间 = 交集**，等阶也是交集；
 *   · `noCore` 是「核心盟约」组里的一枚 chip（没有阵营盟约的干员，本季 51 名）。它不是可以再叠加的
 *     条件，而是这一维的另一端 —— 界面上选它会清掉具体阵营（见 HudApp 的 `toggleChessNoCore`），
 *     所以这里按「没有核心盟约」一条约束判；
 *   · 盟约比对用棋子自带的 `bondIds`：同一名干员的两枚棋子（Ⅰ/Ⅱ、初始/精锐）完全一致，
 *     所以取 `pieces[0]` 就够，不必逐枚比。
 */
export interface ChessFilter {
  tier: number;
  cores: readonly string[];
  adds: readonly string[];
  noCore: boolean;
  /** 隐藏本局已被禁用的干员（ADR-0245） */
  hideBanned?: boolean;
  /** 本局被禁干员 charId 集合（可由 resolveBannedChessCharIds 生成） */
  bannedCharIds?: ReadonlySet<string> | null;
}

/** 棋子图鉴的本局禁用输入（ADR-0245 §2） */
export interface ChessBanContext {
  /** 本局禁用盟约 id 列表；空数组表示尚未读到禁用盟约 */
  bannedBonds: readonly string[];
  /**
   * 服务端本席禁用干员 `charId` 集合；`null` 或空集合表示尚未就绪，
   * 此时在 `bannedBonds` 非空的情况下按盟约规则推导。
   */
  bannedCharIds: ReadonlySet<string> | readonly string[] | null;
}

/** 这名干员有没有核心（阵营）盟约 */
export function hasCoreBond(row: ChessCharRow): boolean {
  return (row.pieces[0]?.bondIds ?? []).some(isCoreBondId);
}

/**
 * 仅凭本局禁用盟约判定一名常规商店干员是否被禁（ADR-0245 §2）：
 *   · 全部棋子均为 `isHidden`（非售）时不按盟约自动推导禁用；
 *   · 具有核心（阵营）盟约时，必须其全部核心盟约均在禁用集中才判为禁用；
 *   · 没有核心盟约时，必须具有至少一条盟约且其全部盟约均在禁用集中才判为禁用。
 */
export function isChessRowBannedByBonds(
  row: ChessCharRow,
  bannedBonds: ReadonlySet<string>,
): boolean {
  if (bannedBonds.size === 0) return false;
  if (row.pieces.length > 0 && row.pieces.every((p) => p.isHidden)) return false;
  const bonds = row.pieces[0]?.bondIds ?? [];
  if (bonds.length === 0) return false;
  const cores = bonds.filter(isCoreBondId);
  if (cores.length > 0) {
    return cores.every((id) => bannedBonds.has(id));
  }
  return bonds.every((id) => bannedBonds.has(id));
}

/**
 * 解析当前对局被禁用的干员 `charId` 集合（ADR-0245 / ADR-0246）：
 *   · 只要 `bannedBonds` 非空（包括 Ban 选 / 选策略阶段与仅内存路径），即按 `isChessRowBannedByBonds`
 *     计算盟约对应的全部常规被禁干员（核心全禁、无核心全禁、双核保活、非售与特殊盟约不误杀）；
 *   · 当服务端本席禁人表 `bannedCharIds` 非空时，将其（含自选位与个体禁用）并入同一集合；
 *   · 二者均未就绪时返回空集合。
 */
export function resolveBannedChessCharIds(
  rows: readonly ChessCharRow[],
  ctx: ChessBanContext,
): Set<string> {
  const out = new Set<string>();
  if (ctx.bannedBonds.length > 0) {
    const bannedBondSet = new Set(ctx.bannedBonds);
    for (const row of rows) {
      if (isChessRowBannedByBonds(row, bannedBondSet)) {
        out.add(row.charId);
      }
    }
  }
  if (ctx.bannedCharIds !== null) {
    for (const id of ctx.bannedCharIds) {
      if (id) out.add(id);
    }
  }
  return out;
}

/** 单条干员行是否在给定的禁用集合中 */
export function isChessRowBanned(
  row: ChessCharRow,
  bannedCharIds: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(bannedCharIds && bannedCharIds.has(row.charId));
}

/** 按筛选条件过滤干员行（组内交集、组间交集，可选隐藏本局被禁干员）。`cores` / `adds` 空集 = 该组不设条件。 */
export function filterChessRows(rows: readonly ChessCharRow[], f: ChessFilter): ChessCharRow[] {
  return rows.filter((row) => {
    if (f.tier && !row.tiers.includes(f.tier)) return false;
    const bonds = row.pieces[0]?.bondIds ?? [];
    if (!f.cores.every((id) => bonds.includes(id))) return false;
    if (f.noCore && hasCoreBond(row)) return false;
    if (!f.adds.every((id) => bonds.includes(id))) return false;
    if (f.hideBanned && f.bannedCharIds?.has(row.charId)) return false;
    return true;
  });
}

/** 卫戍特质：正文开头的 `<获得时>` / `<战斗中>` 是触发时机，剥出来单独画 */
export function parseGarrisonDesc(desc: string): { triggers: string[]; body: string } {
  const triggers: string[] = [];
  let body = desc;
  const re = /^<([^<>]+)>/;
  let m: RegExpExecArray | null = re.exec(body);
  while (m) {
    triggers.push(m[1]);
    body = body.slice(m[0].length);
    m = re.exec(body);
  }
  return { triggers, body };
}

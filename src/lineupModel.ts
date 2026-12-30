/**
 * 阵容预设编辑与按本局禁用自动推荐的**纯内核**（ADR-0244）。
 *
 * 职责：
 *   1. 定义并归一化落盘在 `config.lineups` 中的预设阵容结构（`LineupPreset`）；
 *   2. 从网络旁路 `NetScene`（`bannedUnits` + `ChessResolver`）提取本席被禁干员集合；
 *   3. 按本局限制和上限规则执行排除、降档或加扣分，按所选模式排序。
 *
 * 纯内核纪律：不碰 DOM、不碰 Tauri、不读写配置，只做纯数据变换；
 * `scripts/verify_hud.mjs` 直接 import 本模块喂 fixture 验证行为。
 */

import type { ChessResolver } from "./chessIdentity";
import type { LiveStatus, NetPlayer, RecChess, RecItemUse, Records, RecShopBuy, RecShopRefresh } from "./liveRounds";

/** 预设可选的基础优先级梯度（T0 最高，T3 最低；触发上限降档后实时梯度可继续下探 T4+） */
export const LINEUP_TIERS = ["T0", "T1", "T2", "T3"] as const;
export type LineupTier = (typeof LINEUP_TIERS)[number];
export const LINEUP_POINTS_PER_TIER = 20;

/** 通用或指定干员的装备需求。普通与金色版本共用 trapChesses.charId。 */
export interface LineupEquipment {
  /** 装备标识（`trap_*`），与干员共用商店和本局停追索引 */
  itemId: string;
  /** 未标优先时为候选 */
  priority?: boolean;
}

/** 单个干员需求条目 */
export interface LineupMember {
  /** 干员 id（`char_*`） */
  charId: string;
  /** 是否为必要干员，必要干员被禁时默认排除整套阵容 */
  required?: boolean;
  /** 是否推荐凑精锐（金卡） */
  elite?: boolean;
  /** 指定给这名干员的装备 */
  equipment?: LineupEquipment[];
}

/** 任选干员组（如「能天使 / 空弦 / 灰喉 任选 1 名」） */
export interface LineupMemberGroup {
  /** 分数制下必要组不足时的调整，正扣负加，未设则排除 */
  penalty?: number;
  /** 至少需要几名未被禁（1..members.length） */
  need: number;
  /** 组内可用人数不足时是否排除整套阵容（缺省 true = 必要组） */
  required?: boolean;
  /** 候选干员列表 */
  members: LineupMember[];
}

/** 盟约任选条件组（如「突袭 / 灵巧 至少 1 个可用」） */
export interface LineupBondGroup {
  /** 分数制下组内盟约不足时的调整，正扣负加，未设则排除 */
  penalty?: number;
  /** 至少需要几个盟约未被禁（1..bondIds.length） */
  need: number;
  /** 候选盟约 id 列表（`xxxShip`） */
  bondIds: string[];
}

/** 单条上限降档规则内的条件匹配方式：any = 或（任一被禁即降一次），all = 且（全部被禁才降） */
export type LineupCeilingMatch = "any" | "all";

/** 多条上限规则同时触发时，sum 叠加，max 取最大降档或绝对值最大的单条调整，同值取首条。 */
export type LineupCeilingCombine = "sum" | "max";

/**
 * 上限变化规则（降档但不排除，ADR-0244 §2 / ADR-0246 §4 / ADR-0247 §2）：
 *   · `match = "any"`（缺省，或）：列出的任一盟约/干员被禁，或本局首领/特训命中即触发，多条同时命中也只按本条 `drop` 降一次；
 *   · `match = "all"`（且）：列出的全部盟约与干员被禁，且本局首领（若配）命中任一所选首领、所选特训全部出现时才触发。
 */
export interface LineupCeilingRule {
  id: string;
  /** 该上限方案依赖的盟约 id */
  bondIds: string[];
  /** 该上限方案依赖的干员 charId */
  charIds: string[];
  /** 触发降档的本局最终领袖 id（ADR-0247 §2） */
  bossIds?: string[];
  /** 触发降档的本局随机特训类型（ADR-0247 §2） */
  enemyTypes?: string[];
  /** 规则内条件的组合方式（缺省 `"any"`） */
  match?: LineupCeilingMatch;
  /** 触发时下调的梯度档数（1..4，缺省 1） */
  drop: number;
  /** 分数制下触发时的调整，正扣负加，未设则按降档数换算 */
  penalty?: number;
  /** 可选变阵提示（触发降档时展示，如「无谢拉格转纯叙拉古」） */
  note?: string;
}

/** 一套保存的预设阵容。以下排除条件在分数制下可逐项改为扣分或加分（ADR-0251、0261）。 */
export interface LineupPreset {
  id: string;
  name: string;
  /** 基础优先级梯度（缺省 T1） */
  tier: LineupTier;
  /** 分数制的手填基础分，未设时随梯度换算 */
  score?: number;
  /** 分数制下单项限制的调整，正扣负加，键为「字段名:条目 id」，未设时仍排除 */
  penalties?: Record<string, number>;
  /** 必需可用盟约（任一被禁即排除） */
  requiredBonds: string[];
  /** 必需被禁盟约（任一未被禁即排除，如「莱塔尼亚存在且卡西米尔不存在」，ADR-0246 §3） */
  requireBannedBonds: string[];
  /** 必需被禁干员（任一未被禁即排除，ADR-0246 §3） */
  requireBannedChars: string[];
  /** 忌遇首领（本局最终领袖命中任一即排除，ADR-0247 §2） */
  avoidBossIds: string[];
  /** 忌遇特训敌人类型（本局 3 类随机特训命中任一即排除，ADR-0247 §2） */
  avoidEnemyTypes: string[];
  /** 盟约任选条件组（任一组可用数 < need 即排除） */
  bondGroups: LineupBondGroup[];
  /** 阵容干员需求（其中 `required = true` 的干员被禁即排除） */
  members: LineupMember[];
  /** 任选干员组（`required !== false` 的组可用人数 < need 即排除） */
  memberGroups: LineupMemberGroup[];
  /** 道中抓卡：只追踪持有与商店出货，不参与阵容排除和成型计数 */
  transitMembers: LineupMember[];
  /** 整套阵容的通用装备 */
  equipment?: LineupEquipment[];
  /** 上限变化规则（触发时降档，不排除） */
  ceilingRules: LineupCeilingRule[];
  /** 多条上限规则同时触发时的合并方式：`"sum"` 叠加（缺省）或 `"max"` 取最高不叠加（ADR-0246 §4） */
  ceilingCombine?: LineupCeilingCombine;
  /** 推荐开局策略 `bandId` 列表（可为空） */
  bandIds: string[];
  /** 运营思路自定义文本（多行纯文本，可为空） */
  notes: string;
}

/** 本局禁用与对局环境判定上下文 */
export interface LineupBanContext {
  /** 当前是否按分数推荐，默认使用梯度制 */
  scoreMode?: boolean;
  /** 本局被禁用的盟约 id */
  bannedBonds: readonly string[];
  /**
   * 本局本席被禁用的干员 `charId`。
   * `null` 表示尚未就绪（此时只按盟约筛，不误判为 0 干员被禁）。
   */
  bannedCharIds: ReadonlySet<string> | readonly string[] | null;
  /** 本局最终领袖 id（不含 15 回合前未揭示的隐藏首领，ADR-0247 §2） */
  bossId?: string | null;
  /** 本局抽中的 3 类随机特训类型（ADR-0247 §2） */
  enemyTypes?: readonly string[];
}

/** 一条已触发的上限规则明细 */
export interface TriggeredCeiling {
  rule: LineupCeilingRule;
  missingBonds: string[];
  missingChars: string[];
  matchedBossIds: string[];
  matchedEnemyTypes: string[];
  drop: number;
  penalty: number;
}

/** 限制命中原因，排除和加扣分共用相同的显示口径。 */
interface LineupConflicts {
  /** 被禁用的必需盟约 id */
  blockedBonds: string[];
  /** 要求被禁但本局未被禁（仍然存在）的盟约 id */
  unbannedRequiredBanBonds: string[];
  /** 要求被禁但本局未被禁（仍然存在）的干员 charId */
  unbannedRequiredBanChars: string[];
  /** 命中的忌遇本局最终领袖 id */
  blockedBossId: string | null;
  /** 命中的忌遇本局特训类型 */
  blockedEnemyTypes: string[];
  /** 未达标的盟约任选组下标 */
  blockedBondGroups: number[];
  /** 被禁用的必要干员 charId */
  blockedRequiredChars: string[];
  /** 未达标的必要干员任选组下标 */
  blockedMemberGroups: number[];
}

/** 一套预设在当前禁用上下文下的评估结果，排除项不包含已改为加扣分的限制。 */
export interface EvaluatedLineup extends LineupConflicts {
  preset: LineupPreset;
  /** 在玩家预设列表中的原始顺序（同梯度、同分内按它保序） */
  order: number;
  /** 是否被本局 ban 位或首领/特训条件排除 */
  excluded: boolean;
  /** 阵容固定名单中被禁用的非必要干员 charId（不排除，仅卡面标注） */
  bannedOptionalChars: string[];
  /** 基础梯度数值（T0=0 .. T3=3） */
  baseRank: number;
  /** 触发的上限降档总档数（>= 0） */
  totalDrop: number;
  /** 实时梯度数值（baseRank + totalDrop，越小优先级越高） */
  effectiveRank: number;
  /** 实时梯度文本（`T0` / `T1` / `T2` / `T3` / `T4`…） */
  effectiveTier: string;
  /** 已触发的上限变化规则 */
  triggeredCeilings: TriggeredCeiling[];
  /** 逐项计分的限制，不参与上限规则的合并 */
  triggeredPenalties: { penalty: number; cause: Partial<LineupConflicts> }[];
  baseScore: number;
  ceilingPenalty: number;
  totalPenalty: number;
  effectiveScore: number;
}

export const DEFAULT_LINEUP_TIER: LineupTier = "T1";
const MAX_CEILING_DROP = 4;
const MAX_NOTES_LEN = 2000;
const MAX_NAME_LEN = 48;

export function isLineupTier(v: unknown): v is LineupTier {
  return typeof v === "string" && (LINEUP_TIERS as readonly string[]).includes(v);
}

/** 梯度名 → 整数序（T0 = 0，越小优先级越高） */
export function tierRankOf(tier: LineupTier): number {
  const idx = LINEUP_TIERS.indexOf(tier);
  return idx >= 0 ? idx : 1;
}

/** 梯度换算的默认基础分，编辑预览与实况推荐共用。 */
export function tierScoreOf(tier: LineupTier): number {
  return 100 - tierRankOf(tier) * LINEUP_POINTS_PER_TIER;
}

/** 分数可显式填 0，仅基础分另有非负限制。 */
function isLineupScore(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** 整数序 → 梯度显示文本（0 → `T0`，4 → `T4`） */
export function tierLabelOf(rank: number): string {
  const safe = Number.isFinite(rank) ? Math.max(0, Math.round(rank)) : 1;
  return `T${safe}`;
}

function uniqueStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

function byEquipmentPriority(a: LineupEquipment, b: LineupEquipment): number {
  return Number(b.priority === true) - Number(a.priority === true);
}

/** 预设与各类成员共用同一份装备格式；同一项只保留一件，优先标记取并集。 */
function normalizeLineupEquipment(raw: unknown): LineupEquipment[] {
  if (!Array.isArray(raw)) return [];
  const equipment = new Map<string, LineupEquipment>();
  for (const item of raw) {
    const itemId = typeof item?.itemId === "string" ? item.itemId.trim() : "";
    if (!itemId.startsWith("trap_")) continue;
    const entry: LineupEquipment = equipment.get(itemId) ?? { itemId };
    if (item.priority === true) entry.priority = true;
    equipment.set(itemId, entry);
  }
  return [...equipment.values()].sort(byEquipmentPriority);
}

export function normalizeLineupMembers(raw: unknown, allowRequired = true): LineupMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LineupMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const charId = typeof o.charId === "string" ? o.charId.trim() : "";
    if (!charId || seen.has(charId)) continue;
    seen.add(charId);
    const member: LineupMember = { charId };
    if (allowRequired && o.required === true) member.required = true;
    if (o.elite === true) member.elite = true;
    const equipment = normalizeLineupEquipment(o.equipment);
    if (equipment.length) member.equipment = equipment;
    out.push(member);
  }
  return out;
}

export function normalizeLineupBondGroups(raw: unknown): LineupBondGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupBondGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const bondIds = uniqueStrings(o.bondIds);
    if (!bondIds.length) continue;
    const need = clampInt(o.need, 1, bondIds.length, 1);
    const group: LineupBondGroup = { need, bondIds };
    if (isLineupScore(o.penalty)) group.penalty = o.penalty;
    out.push(group);
  }
  return out;
}

export function normalizeLineupMemberGroups(raw: unknown): LineupMemberGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupMemberGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const members = normalizeLineupMembers(o.members, false);
    if (!members.length) continue;
    const need = clampInt(o.need, 1, members.length, 1);
    const group: LineupMemberGroup = { need, members };
    if (o.required === false) group.required = false;
    else group.required = true;
    if (group.required && isLineupScore(o.penalty)) group.penalty = o.penalty;
    out.push(group);
  }
  return out;
}

export function normalizeLineupCeilingRules(raw: unknown): LineupCeilingRule[] {
  if (!Array.isArray(raw)) return [];
  const out: LineupCeilingRule[] = [];
  let seq = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const bondIds = uniqueStrings(o.bondIds);
    const charIds = uniqueStrings(o.charIds);
    const bossIds = uniqueStrings(o.bossIds);
    const enemyTypes = uniqueStrings(o.enemyTypes);
    if (!bondIds.length && !charIds.length && !bossIds.length && !enemyTypes.length) continue;
    seq += 1;
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : `ceil_${seq}`;
    const match: LineupCeilingMatch = o.match === "all" ? "all" : "any";
    const drop = clampInt(o.drop, 1, MAX_CEILING_DROP, 1);
    const note = typeof o.note === "string" ? o.note.trim().slice(0, 120) : "";
    const rule: LineupCeilingRule = { id, bondIds, charIds, match, drop };
    if (isLineupScore(o.penalty)) rule.penalty = o.penalty;
    if (bossIds.length) rule.bossIds = bossIds;
    if (enemyTypes.length) rule.enemyTypes = enemyTypes;
    if (note) rule.note = note;
    out.push(rule);
  }
  return out;
}

/** 构造一份空白预设草稿 */
export function createEmptyLineupPreset(id: string): LineupPreset {
  return {
    id,
    name: "",
    tier: DEFAULT_LINEUP_TIER,
    requiredBonds: [],
    requireBannedBonds: [],
    requireBannedChars: [],
    avoidBossIds: [],
    avoidEnemyTypes: [],
    bondGroups: [],
    members: [],
    memberGroups: [],
    transitMembers: [],
    ceilingRules: [],
    ceilingCombine: "sum",
    bandIds: [],
    notes: "",
  };
}

/** 预设未手填名称时的默认命名：取前三个必需/关联盟约名拼接，否则「未命名阵容」 */
export function autoLineupName(
  preset: Pick<LineupPreset, "name" | "requiredBonds" | "bondGroups">,
  bondNameOf: (bondId: string) => string,
): string {
  const trimmed = preset.name.trim().slice(0, MAX_NAME_LEN);
  if (trimmed) return trimmed;
  const ids = [
    ...preset.requiredBonds,
    ...preset.bondGroups.flatMap((g) => g.bondIds),
  ];
  const unique = [...new Set(ids)].slice(0, 3);
  if (!unique.length) return "未命名阵容";
  return unique.map((id) => bondNameOf(id) || id).join(" · ").slice(0, MAX_NAME_LEN);
}

/** 单套预设归一化（脏字段回落默认，保证读写幂等） */
export function normalizeLineupPreset(raw: unknown, fallbackId = "lineup_1"): LineupPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : fallbackId;
  const name = typeof o.name === "string" ? o.name.trim().slice(0, MAX_NAME_LEN) : "";
  const tier = isLineupTier(o.tier) ? o.tier : DEFAULT_LINEUP_TIER;
  const requiredBonds = uniqueStrings(o.requiredBonds);
  const reqSet = new Set(requiredBonds);
  // 同一盟约不能同时出现在必需与必禁中：以必需优先，剔除冲突项
  const requireBannedBonds = uniqueStrings(o.requireBannedBonds).filter((id) => !reqSet.has(id));
  const requireBannedChars = uniqueStrings(o.requireBannedChars);
  const avoidBossIds = uniqueStrings(o.avoidBossIds);
  const avoidEnemyTypes = uniqueStrings(o.avoidEnemyTypes);
  const bondGroups = normalizeLineupBondGroups(o.bondGroups);
  const members = normalizeLineupMembers(o.members);
  // 仅保留仍是限制项的分数。任选组的分数跟随组对象，删组或重排不串位。
  const penalties: Record<string, number> = {};
  if (o.penalties && typeof o.penalties === "object") {
    const configured = o.penalties as Record<string, unknown>;
    const limits = {
      requiredBonds, requireBannedBonds, requireBannedChars, avoidBossIds, avoidEnemyTypes,
      members: members.filter((m) => m.required).map((m) => m.charId),
    };
    for (const [kind, ids] of Object.entries(limits)) {
      for (const id of ids) {
        const key = `${kind}:${id}`;
        if (isLineupScore(configured[key])) penalties[key] = configured[key];
      }
    }
  }
  const memberGroups = normalizeLineupMemberGroups(o.memberGroups);
  const transitMembers = normalizeLineupMembers(o.transitMembers, false);
  const equipment = normalizeLineupEquipment(o.equipment);
  const ceilingRules = normalizeLineupCeilingRules(o.ceilingRules);
  const ceilingCombine: LineupCeilingCombine = o.ceilingCombine === "max" ? "max" : "sum";
  const bandIds = uniqueStrings(o.bandIds);
  const notes =
    typeof o.notes === "string"
      ? o.notes.replace(/\r\n/g, "\n").slice(0, MAX_NOTES_LEN)
      : "";
  return {
    id,
    name: name || "未命名阵容",
    tier,
    ...(isLineupScore(o.score) && o.score >= 0 ? { score: o.score } : {}),
    ...(Object.keys(penalties).length ? { penalties } : {}),
    requiredBonds,
    requireBannedBonds,
    requireBannedChars,
    avoidBossIds,
    avoidEnemyTypes,
    bondGroups,
    members,
    memberGroups,
    transitMembers,
    ...(equipment.length ? { equipment } : {}),
    ceilingRules,
    ceilingCombine,
    bandIds,
    notes,
  };
}

/** 整份 `config.lineups` 归一化（去重 id，保留玩家排定的顺序） */
export function normalizeLineupPresets(raw: unknown): LineupPreset[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LineupPreset[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const p = normalizeLineupPreset(raw[i], `lineup_${i + 1}`);
    if (!p) continue;
    let id = p.id;
    if (seen.has(id)) {
      let suffix = 2;
      while (seen.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    seen.add(id);
    out.push(id === p.id ? p : { ...p, id });
  }
  return out;
}

/**
 * 从网络旁路 `NetScene` 提取本席被禁干员 `charId` 集合（ADR-0244 §3.1）。
 *
 * - 当 `players` 为空、找不到本席、或本席 `bannedUnits` 为空（如匹配早期 `802` 帧）时，
 *   返回 `null` —— 表示「个人禁人表尚未就绪」，调用方此时只按禁用盟约筛选；
 * - 当本席 `bannedUnits` 非空（`300` 完整同步帧）时，通过 `ChessResolver.chessByIdent(ident, owner)`
 *   把被禁的棋子数字编号（含本席 DIY 自选槽位）统一解析为 `charId` 集合。
 */
export function bannedCharIdsFromNet(
  players: readonly Pick<NetPlayer, "index" | "bannedUnits">[] | null | undefined,
  selfIndex: number | null | undefined,
  resolver: Pick<ChessResolver, "chessByIdent">,
): Set<string> | null {
  if (!players?.length) return null;
  const target =
    (typeof selfIndex === "number" && selfIndex > 0
      ? players.find((p) => p.index === selfIndex)
      : null) ?? (players.length === 1 ? players[0] : null);
  if (!target || !target.bannedUnits?.length) return null;
  const owner = target.index > 0 ? target.index : 0;
  const set = new Set<string>();
  let totalIdents = 0;
  for (const group of target.bannedUnits) {
    for (const ident of group.chessIdentifiers ?? []) {
      totalIdents += 1;
      const entry = resolver.chessByIdent(ident, owner);
      if (entry.charId) set.add(entry.charId);
    }
  }
  // `bannedUnits` 结构在但没有任何棋子编号时，同样视作未就绪
  return totalIdents > 0 ? set : null;
}

function toCharSet(
  raw: ReadonlySet<string> | readonly string[] | null,
): ReadonlySet<string> | null {
  if (raw === null) return null;
  return raw instanceof Set ? raw : new Set(raw);
}

/** 当前禁用上下文是否已读到本局 ban 位（盟约或个人禁人表任一非空） */
export function isLineupBanReady(ctx: LineupBanContext): boolean {
  if (ctx.bannedBonds.length > 0) return true;
  if (ctx.bannedCharIds === null) return false;
  const size = "size" in ctx.bannedCharIds ? ctx.bannedCharIds.size : ctx.bannedCharIds.length;
  return size > 0;
}

/** 评估单套预设在当前禁用与对局环境下的可用性、实时梯度和得分 */
export function evaluateLineup(
  preset: LineupPreset,
  ctx: LineupBanContext,
  order = 0,
): EvaluatedLineup {
  const bannedBonds = new Set(ctx.bannedBonds);
  const bannedChars = toCharSet(ctx.bannedCharIds);
  const liveBossId = typeof ctx.bossId === "string" && ctx.bossId ? ctx.bossId : null;
  const liveEnemyTypes = new Set(ctx.enemyTypes ?? []);

  const triggeredPenalties: EvaluatedLineup["triggeredPenalties"] = [];
  const penalties = preset.penalties;
  // 仅对已命中的限制判定一次，避免同一项既计分又排除。
  function excludes(penalty: number | undefined, cause: Partial<LineupConflicts>): boolean {
    if (!ctx.scoreMode || penalty === undefined) return true;
    triggeredPenalties.push({ penalty, cause });
    return false;
  }

  const blockedBonds = preset.requiredBonds.filter(
    (id) => bannedBonds.has(id) && excludes(penalties?.[`requiredBonds:${id}`], { blockedBonds: [id] }),
  );
  const unbannedRequiredBanBonds = (preset.requireBannedBonds ?? []).filter(
    (id) => !bannedBonds.has(id) &&
      excludes(penalties?.[`requireBannedBonds:${id}`], { unbannedRequiredBanBonds: [id] }),
  );
  const unbannedRequiredBanChars =
    bannedChars !== null
      ? (preset.requireBannedChars ?? []).filter(
          (id) => !bannedChars.has(id) &&
            excludes(penalties?.[`requireBannedChars:${id}`], { unbannedRequiredBanChars: [id] }),
        )
      : [];
  const blockedBossId =
    liveBossId && (preset.avoidBossIds ?? []).includes(liveBossId) &&
    excludes(penalties?.[`avoidBossIds:${liveBossId}`], { blockedBossId: liveBossId })
      ? liveBossId
      : null;
  const blockedEnemyTypes = (preset.avoidEnemyTypes ?? []).filter(
    (t) => liveEnemyTypes.has(t) && excludes(penalties?.[`avoidEnemyTypes:${t}`], { blockedEnemyTypes: [t] }),
  );
  const blockedBondGroups: number[] = [];
  preset.bondGroups.forEach((g, idx) => {
    if (!g.bondIds.length) return;
    const avail = g.bondIds.filter((id) => !bannedBonds.has(id)).length;
    const need = Math.min(g.bondIds.length, Math.max(1, g.need));
    if (avail < need && excludes(g.penalty, { blockedBondGroups: [idx] })) blockedBondGroups.push(idx);
  });

  const blockedRequiredChars: string[] = [];
  const bannedOptionalChars: string[] = [];
  if (bannedChars !== null) {
    for (const m of preset.members) {
      if (!bannedChars.has(m.charId)) continue;
      if (!m.required) bannedOptionalChars.push(m.charId);
      else if (excludes(penalties?.[`members:${m.charId}`], { blockedRequiredChars: [m.charId] })) {
        blockedRequiredChars.push(m.charId);
      }
    }
  }

  const blockedMemberGroups: number[] = [];
  if (bannedChars !== null) {
    preset.memberGroups.forEach((g, idx) => {
      if (g.required === false || !g.members.length) return;
      const avail = g.members.filter((m) => !bannedChars.has(m.charId)).length;
      const need = Math.min(g.members.length, Math.max(1, g.need));
      if (avail < need && excludes(g.penalty, { blockedMemberGroups: [idx] })) blockedMemberGroups.push(idx);
    });
  }

  const excluded =
    blockedBonds.length > 0 ||
    unbannedRequiredBanBonds.length > 0 ||
    unbannedRequiredBanChars.length > 0 ||
    blockedBossId !== null ||
    blockedEnemyTypes.length > 0 ||
    blockedBondGroups.length > 0 ||
    blockedRequiredChars.length > 0 ||
    blockedMemberGroups.length > 0;

  const triggeredCeilings: TriggeredCeiling[] = [];
  let totalDrop = 0;
  let ceilingPenalty = 0;
  if (excluded) {
    // 已排除的阵容只显示排除原因，不再计分。
    triggeredPenalties.length = 0;
  } else {
    for (const rule of preset.ceilingRules) {
      const ruleBossIds = rule.bossIds ?? [];
      const ruleEnemyTypes = rule.enemyTypes ?? [];
      const hasBonds = rule.bondIds.length > 0;
      const hasChars = rule.charIds.length > 0;
      const hasBosses = ruleBossIds.length > 0;
      const hasEnemyTypes = ruleEnemyTypes.length > 0;
      if (!hasBonds && !hasChars && !hasBosses && !hasEnemyTypes) continue;
      const missingBonds = rule.bondIds.filter((id) => bannedBonds.has(id));
      const missingChars =
        bannedChars !== null ? rule.charIds.filter((id) => bannedChars.has(id)) : [];
      const matchedBossIds =
        liveBossId && ruleBossIds.includes(liveBossId) ? [liveBossId] : [];
      const matchedEnemyTypes = ruleEnemyTypes.filter((t) => liveEnemyTypes.has(t));
      const match: LineupCeilingMatch = rule.match === "all" ? "all" : "any";
      const triggered =
        match === "all"
          ? (!hasBonds || missingBonds.length === rule.bondIds.length) &&
            (!hasChars || (bannedChars !== null && missingChars.length === rule.charIds.length)) &&
            (!hasBosses || matchedBossIds.length > 0) &&
            (!hasEnemyTypes || matchedEnemyTypes.length === ruleEnemyTypes.length)
          : missingBonds.length > 0 ||
            missingChars.length > 0 ||
            matchedBossIds.length > 0 ||
            matchedEnemyTypes.length > 0;
      if (triggered) {
        const drop = clampInt(rule.drop, 1, MAX_CEILING_DROP, 1);
        const penalty = rule.penalty ?? drop * LINEUP_POINTS_PER_TIER;
        triggeredCeilings.push({
          rule,
          missingBonds,
          missingChars,
          matchedBossIds,
          matchedEnemyTypes,
          drop,
          penalty,
        });
        if (preset.ceilingCombine === "max") {
          totalDrop = Math.max(totalDrop, drop);
          if (Math.abs(penalty) > Math.abs(ceilingPenalty)) ceilingPenalty = penalty;
        } else {
          totalDrop += drop;
          ceilingPenalty += penalty;
        }
      }
    }
  }

  const baseRank = tierRankOf(preset.tier);
  const effectiveRank = baseRank + totalDrop;
  const effectiveTier = tierLabelOf(effectiveRank);
  const baseScore = preset.score ?? tierScoreOf(preset.tier);
  const totalPenalty = triggeredPenalties.reduce((sum, t) => sum + t.penalty, ceilingPenalty);

  return {
    preset,
    order,
    excluded,
    blockedBonds,
    unbannedRequiredBanBonds,
    unbannedRequiredBanChars,
    blockedBossId,
    blockedEnemyTypes,
    blockedBondGroups,
    blockedRequiredChars,
    blockedMemberGroups,
    bannedOptionalChars,
    baseRank,
    totalDrop,
    effectiveRank,
    effectiveTier,
    triggeredCeilings,
    triggeredPenalties,
    baseScore,
    ceilingPenalty,
    totalPenalty,
    effectiveScore: baseScore - totalPenalty,
  };
}

/**
 * 评估全部预设：返回完整评估表（供编辑页展示每套状态）与筛除被 ban 后按优先级降序排列的推荐表（供实况窗下拉使用）。
 *
 * 实时梯度升序或分数降序，平手时保持玩家预设的原始顺序。
 */
export function recommendLineups(
  presets: readonly LineupPreset[],
  ctx: LineupBanContext,
): {
  all: EvaluatedLineup[];
  available: EvaluatedLineup[];
} {
  const all = presets.map((p, idx) => evaluateLineup(p, ctx, idx));
  const available = all
    .filter((item) => !item.excluded)
    .sort((a, b) =>
      (ctx.scoreMode ? b.effectiveScore - a.effectiveScore : a.effectiveRank - b.effectiveRank) ||
      a.order - b.order,
    );
  return { all, available };
}

export interface LineupNameLookup {
  bondName: (bondId: string) => string;
  charName: (charId: string) => string;
  bossName?: (bossId: string) => string;
  enemyTypeName?: (enemyType: string) => string;
}

/**
 * 生成排除原因的简短状态摘要（如 `禁盟约 维多利亚` / `忌首领 假想敌：胄`）。
 * 只陈述数据状态，不写操作引导（ADR-0063）。
 */
export function formatExclusionSummary(
  ev: EvaluatedLineup,
  look: LineupNameLookup,
): string {
  return ev.excluded ? formatConflicts(ev, ev.preset, look) : "";
}

/** 同一种命中原因可导致排除或加扣分，两处使用相同的名称和任选组门槛。 */
function formatConflicts(
  ev: Partial<LineupConflicts>,
  preset: LineupPreset,
  look: LineupNameLookup,
  bonus = false,
): string {
  const parts: string[] = [];
  if (ev.blockedBonds?.length) {
    parts.push(`禁盟约 ${ev.blockedBonds.map((id) => look.bondName(id) || id).join("、")}`);
  }
  if (ev.unbannedRequiredBanBonds?.length) {
    parts.push(`未禁盟约 ${ev.unbannedRequiredBanBonds.map((id) => look.bondName(id) || id).join("、")}`);
  }
  if (ev.unbannedRequiredBanChars?.length) {
    parts.push(`未禁干员 ${ev.unbannedRequiredBanChars.map((id) => look.charName(id) || id).join("、")}`);
  }
  if (ev.blockedBossId) {
    parts.push(`${bonus ? "遇" : "忌"}首领 ${look.bossName?.(ev.blockedBossId) || ev.blockedBossId}`);
  }
  if (ev.blockedEnemyTypes?.length) {
    parts.push(
      `${bonus ? "遇" : "忌"}特训 ${ev.blockedEnemyTypes.map((t) => look.enemyTypeName?.(t) || t).join("、")}`,
    );
  }
  if (ev.blockedBondGroups?.length) {
    const labels = ev.blockedBondGroups.map((idx) => {
      const g = preset.bondGroups[idx];
      if (!g) return "";
      return `${g.bondIds.map((id) => look.bondName(id) || id).join("/")} 不足${g.need}`;
    }).filter(Boolean);
    if (labels.length) parts.push(`盟约组 ${labels.join("；")}`);
  }
  if (ev.blockedRequiredChars?.length) {
    parts.push(`禁干员 ${ev.blockedRequiredChars.map((id) => look.charName(id) || id).join("、")}`);
  }
  if (ev.blockedMemberGroups?.length) {
    const labels = ev.blockedMemberGroups.map((idx) => {
      const g = preset.memberGroups[idx];
      if (!g) return "";
      return `${g.members.map((m) => look.charName(m.charId) || m.charId).join("/")} 不足${g.need}`;
    }).filter(Boolean);
    if (labels.length) parts.push(`任选组 ${labels.join("；")}`);
  }
  return parts.join(" · ");
}

/** 预设和实况明细均按实际得分变化显示，负扣分显示为加分。 */
export function formatLineupPenalty(penalty: number): string {
  return `${penalty < 0 ? "+" : ""}${-penalty}分`;
}

/** 生成单条触发的上限变化摘要。 */
export function formatTriggeredCeiling(
  tc: TriggeredCeiling,
  look: LineupNameLookup,
  scoreMode = false,
): string {
  const missing = [
    ...tc.missingBonds.map((id) => look.bondName(id) || id),
    ...tc.missingChars.map((id) => look.charName(id) || id),
  ];
  const encountered = [
    ...(tc.matchedBossIds ?? []).map((id) => look.bossName?.(id) || id),
    ...(tc.matchedEnemyTypes ?? []).map((t) => look.enemyTypeName?.(t) || t),
  ];
  const isAll = tc.rule.match === "all";
  const segs: string[] = [];
  if (missing.length) {
    const allMulti = isAll && missing.length > 1;
    segs.push(`${allMulti ? "同缺" : "缺"} ${missing.join(allMulti ? "+" : "、")}`);
  }
  if (encountered.length) {
    const allMulti = isAll && encountered.length > 1;
    segs.push(`${allMulti ? "同遇" : "遇"} ${encountered.join(allMulti ? "+" : "、")}`);
  }
  const change = scoreMode ? formatLineupPenalty(tc.penalty) : `-${tc.drop}档`;
  const head = segs.length ? `${segs.join(" · ")}（${change}）` : change;
  return tc.rule.note ? `${head} · ${tc.rule.note}` : head;
}

/** 阵容列表和实况窗展示同一份本局降档或加扣分明细。 */
export function formatLineupChanges(
  ev: EvaluatedLineup,
  look: LineupNameLookup,
  scoreMode: boolean,
): string[] {
  if (ev.excluded) return [];
  const lines = ev.triggeredPenalties.map(
    (t) => `${formatConflicts(t.cause, ev.preset, look, t.penalty < 0)}（${formatLineupPenalty(t.penalty)}）`,
  );
  for (const tc of ev.triggeredCeilings) lines.push(formatTriggeredCeiling(tc, look, scoreMode));
  const highestOnly = ev.triggeredCeilings.length > 1 && ev.preset.ceilingCombine === "max";
  if (highestOnly) {
    lines.push(scoreMode ? `上限不叠加 · 计 ${formatLineupPenalty(ev.ceilingPenalty)}` : `不叠加 · 共 -${ev.totalDrop}档`);
  }
  if (scoreMode && lines.length > 1 && (!highestOnly || ev.triggeredPenalties.length)) {
    lines.push(`合计 ${formatLineupPenalty(ev.totalPenalty)}`);
  }
  return lines;
}

// ── 预设导入 / 导出（JSON + 文本分享码，ADR-0247 §1） ────────────────────────

export const LINEUP_SHARE_PREFIX = "SPH-LU1:";

export interface LineupTransferEnvelope {
  format: "sph-lineups";
  version: 1;
  lineups: LineupPreset[];
}

export type LineupImportResult =
  | { ok: true; lineups: LineupPreset[] }
  | { ok: false; error: string };

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(encoded: string): Uint8Array | null {
  try {
    const clean = encoded.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (!clean || /[^A-Za-z0-9+/=]/.test(clean)) return null;
    const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
    const bin = atob(clean + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/** 导出标准信封格式 JSON 字符串（用于下载 `.json` 文件或复制文本） */
export function exportLineupsJson(presets: readonly LineupPreset[]): string {
  const envelope: LineupTransferEnvelope = {
    format: "sph-lineups",
    version: 1,
    lineups: normalizeLineupPresets(presets),
  };
  return JSON.stringify(envelope, null, 2);
}

/** 导出单套或整份预设的紧凑分享码（`SPH-LU1:...`） */
export function encodeLineupShareCode(presets: readonly LineupPreset[]): string {
  const envelope: LineupTransferEnvelope = {
    format: "sph-lineups",
    version: 1,
    lineups: normalizeLineupPresets(presets),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  return `${LINEUP_SHARE_PREFIX}${bytesToBase64Url(bytes)}`;
}

const KNOWN_PRESET_KEYS = [
  "name",
  "tier",
  "score",
  "penalties",
  "requiredBonds",
  "requireBannedBonds",
  "requireBannedChars",
  "avoidBossIds",
  "avoidEnemyTypes",
  "bondGroups",
  "members",
  "memberGroups",
  "transitMembers",
  "equipment",
  "ceilingRules",
  "bandIds",
  "notes",
] as const;

function looksLikePresetObject(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return KNOWN_PRESET_KEYS.some((k) => k in o);
}

/** 解析用户粘贴或上传的分享码 / JSON 文本，返回归一化后的预设列表 */
export function parseLineupsImport(raw: string): LineupImportResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "内容为空" };

  let jsonText = trimmed;
  if (trimmed.startsWith(LINEUP_SHARE_PREFIX)) {
    const body = trimmed.slice(LINEUP_SHARE_PREFIX.length);
    const bytes = base64UrlToBytes(body);
    if (!bytes) return { ok: false, error: "分享码损坏或格式不正确" };
    try {
      jsonText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, error: "分享码解码失败" };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: "JSON 或分享码格式无法识别" };
  }

  let rawList: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o.lineups)) {
      rawList = o.lineups;
    } else if (looksLikePresetObject(o)) {
      rawList = [o];
    }
  }

  if (!rawList) return { ok: false, error: "未找到阵容列表字段" };
  const validItems = rawList.filter(looksLikePresetObject);
  if (!validItems.length) return { ok: false, error: "内容里没有有效阵容" };

  const normalized = normalizeLineupPresets(validItems);
  if (!normalized.length) return { ok: false, error: "内容里没有有效阵容" };
  return { ok: true, lineups: normalized };
}

/** 合并或覆盖导入的预设（`merge` 保留原顺序且为冲突 ID 生成新后缀，`replace` 整份替换） */
export function mergeImportedLineups(
  existing: readonly LineupPreset[],
  incoming: readonly LineupPreset[],
  mode: "merge" | "replace",
): LineupPreset[] {
  if (mode === "replace") {
    return normalizeLineupPresets(incoming);
  }
  return normalizeLineupPresets([...existing, ...incoming]);
}

// ── 实况窗追牌进度与当前备战商店高亮（ADR-0247 §3） ────────────────────────

/** 商店处于可购买窗口的阶段枚举：2 特训备战 / 3 备战 / 103 重开特训备战 */
export const LINEUP_SHOP_PREP_STATES: ReadonlySet<number> = new Set([2, 3, 103]);

/** 一名玩家持有的同名干员统计，站位未知只计持有 */
export interface LineupOwnedInfo {
  charId: string;
  /** 持有总实例数（初始 + 精锐） */
  total: number;
  /** 初始态实例数 */
  normal: number;
  /** 精锐态实例数 */
  elite: number;
  /** 上阵数量（`posKnown && pos > 0`） */
  field: number;
  /** 备战区数量（`posKnown && pos <= 0`） */
  bench: number;
}

/** 当前备战商店仍在架上的同一种干员或装备 */
export interface LineupShopOffer {
  charId: string;
  /** 商店货架上当前未买的张数 */
  count: number;
  /** 最低标价（金币） */
  minPrice: number;
  /** 是否有至少一格已冻结 */
  frozen: boolean;
}

/** 在售阵容目标（ADR-0254）或悬赏选卡时的一个货位（ADR-0260）。 */
export interface LineupShopTarget {
  name: string;
  price: number;
  count: number;
  kind: "required" | "normal" | "transit" | "preview";
  equipment?: boolean;
  slot?: number;
  charId?: string | null;
  frozen?: boolean;
  golden?: boolean;
}

export type LineupMemberTrackStatus = "done" | "partial" | "missing";

export interface LineupMemberTrack {
  charId: string;
  status: LineupMemberTrackStatus;
  owned: LineupOwnedInfo | null;
  /** 本局单人停追或道中抓卡已结束 */
  stopped: boolean;
  /** 当前备战商店正好在售且仍需抓取 */
  inShop: boolean;
  shop: LineupShopOffer | null;
}

export interface LineupGroupTrack {
  need: number;
  /** 已达标成员数（无精锐要求有即算 1；标精锐则需已精锐） */
  got: number;
  /** 已持有任意形态的成员数 */
  ownedCount: number;
  done: boolean;
  members: Record<string, LineupMemberTrack>;
}

/** 佩戴者与使用目标只记已识别的干员，每个实例记录一次。 */
interface LineupEquipmentInfo {
  owned: number;
  used: number;
  carriers: string[];
  usedOn: string[];
}

export interface LineupEquipmentTrack extends LineupEquipmentInfo {
  itemId: string;
  priority: boolean;
  targets: string[];
  /** 尚未正确佩戴或使用的指定干员 */
  pending: string[];
  needed: number;
  /** 当前还需要买入，已有足量待装装备时为 false */
  missing: boolean;
  stopped: boolean;
  inShop: boolean;
  shop: LineupShopOffer | null;
}

export interface LineupProgress {
  /** 是否已有实时对局布阵或商店数据（未进局 / 仅 Ban 选阶段时为 false） */
  active: boolean;
  /** 固定干员追踪（key = charId） */
  members: Record<string, LineupMemberTrack>;
  /** 任选干员组追踪（与 `preset.memberGroups` 一一对应） */
  groups: LineupGroupTrack[];
  /** 道中抓卡追踪（key = charId） */
  transit: Record<string, LineupMemberTrack>;
  /** 按装备合并通用和指定目标，不计入干员成型进度 */
  equipment: LineupEquipmentTrack[];
  /** 已完成项总数（固定干员完成数 + 已凑齐任选组数） */
  doneCount: number;
  /** 总需求项数（未禁固定干员数 + 任选组数） */
  totalCount: number;
  /** 当前商店刷出且仍需抓取的最终阵容干员去重数 */
  shopHitCount: number;
  /** 当前商店刷出且仍需抓取的道中干员数 */
  transitShopHitCount: number;
}

/**
 * 从一名玩家的棋子列表汇总每名干员的场上 / 备战区 / 初始 / 精锐持有数。
 * 跳过装备 / 法术 / 装置（`kind !== 0`），经 `ChessResolver.chessById` 覆盖自选（DIY）位。
 */
export function buildLineupOwnedMap(
  chess: readonly RecChess[] | null | undefined,
  owner: number,
  resolver: Pick<ChessResolver, "chessById">,
): Map<string, LineupOwnedInfo> {
  const map = new Map<string, LineupOwnedInfo>();
  if (!chess?.length) return map;
  for (const c of chess) {
    if (c.kind !== 0 || !c.id) continue;
    const entry = resolver.chessById(c.id, owner);
    if (!entry.charId || entry.item) continue;
    const info = map.get(entry.charId) ?? {
      charId: entry.charId,
      total: 0,
      normal: 0,
      elite: 0,
      field: 0,
      bench: 0,
    };
    info.total += 1;
    if (entry.golden) info.elite += 1;
    else info.normal += 1;
    if (c.posKnown) {
      if (c.pos > 0) info.field += 1;
      else info.bench += 1;
    }
    map.set(entry.charId, info);
  }
  return map;
}

/** 从本席当前布阵与本局消耗记录汇总装备。普通装备只看现有实例（ADR-0255）。 */
export function buildLineupEquipmentMap(
  chess: readonly RecChess[],
  owner: number,
  resolver: Pick<ChessResolver, "chessById">,
  uses: readonly RecItemUse[] = [],
): Map<string, LineupEquipmentInfo> {
  const map = new Map<string, LineupEquipmentInfo>();
  const seen = new Set<number>();
  const operators = new Map<number, string>();
  for (const c of chess) {
    if (c.kind === 0 && c.inst > 0) operators.set(c.inst, c.id);
  }

  function record(id: string, inst: number | undefined, used: boolean, target?: string) {
    if (inst && seen.has(inst)) return;
    const entry = resolver.chessById(id, owner);
    if (!entry.item || !entry.charId || (used && !entry.consume)) return;
    if (inst) seen.add(inst);
    const info: LineupEquipmentInfo = map.get(entry.charId) ?? { owned: 0, used: 0, carriers: [], usedOn: [] };
    if (used) info.used += 1;
    else info.owned += 1;
    if (target && (used || !entry.consume)) {
      const actor = resolver.chessById(target, owner);
      if (actor.charId && !actor.item) (used ? info.usedOn : info.carriers).push(actor.charId);
    }
    map.set(entry.charId, info);
  }

  // 使用记录可能先于持仓更新。同一实例已经消耗就不再算作持有。
  for (const u of uses) {
    record(u.item, u.itemInst, true, u.target || operators.get(u.targetInst ?? 0));
  }
  for (const c of chess) {
    if (c.kind !== 1 && c.kind !== 2) continue;
    const carrier = c.carrier ?? 0;
    record(c.id, c.inst, false, carrier > 0 ? operators.get(carrier) || c.carrierId : undefined);
  }
  return map;
}

type LineupCompetitor = LineupOwnedInfo & { index: number; name: string | null };

/** 按本回合布阵统计同名干员的持有者，每名队友只占一行（ADR-0249 §3）。 */
export function buildLineupCompetitionMap(
  records: Records | null | undefined,
  status: LiveStatus | null | undefined,
  selfIndex: number,
  resolver: Pick<ChessResolver, "chessById">,
): Map<string, LineupCompetitor[]> {
  const map = new Map<string, LineupCompetitor[]>();
  if (!records || !status || status.round <= 0) return map;
  const self = selfIndex || records.selfIndex;
  if (self <= 0) return map;
  for (const p of records.players) {
    if (p.index <= 0 || p.index === self || p.online === false || p.offlineAt) continue;
    const player = status.players.find((s) => s.uid === p.index);
    if (player?.finish || player?.connect === false) continue;
    const current = p.rounds.find((r) => r.round === status.round);
    if (!current) continue;
    for (const [charId, info] of buildLineupOwnedMap(current.chess, p.index, resolver)) {
      const owners = map.get(charId) ?? [];
      owners.push({ ...info, index: p.index, name: p.name });
      map.set(charId, owners);
    }
  }
  return map;
}

/**
 * 从实时商店流水（`Records.shopRefreshes` / `shopBuys`）提取**当前备战商店仍在架上**的干员和装备。
 * 仅在备战阶段（`state ∈ {2, 3, 103}`）且最新快照回合与当前回合一致时有效；
 * 同一版已买的货位先扣除。追卡按身份合并，悬赏预览逐格保留（ADR-0260）。
 */
export function buildLiveShop(input: {
  refreshes?: readonly RecShopRefresh[] | null;
  buys?: readonly RecShopBuy[] | null;
  currentRound: number;
  state: number | null;
  owner: number;
  resolver: Pick<ChessResolver, "chessByIdent">;
}): { byChar: Map<string, LineupShopOffer>; preview: LineupShopTarget[] } {
  const byChar = new Map<string, LineupShopOffer>();
  const preview: (LineupShopTarget & { slot: number })[] = [];
  const out = { byChar, preview };
  const { refreshes, buys, currentRound, state, owner, resolver } = input;
  if (!refreshes?.length || currentRound <= 0) return out;
  if (state !== null && !LINEUP_SHOP_PREP_STATES.has(state)) return out;

  // 找当前回合最新的一版（`shopRefreshes` 已按 `(round, seq)` 排序，仍用遍历取最大保证稳健）
  let latest: RecShopRefresh | null = null;
  let showPreview = (currentRound === 3 || currentRound === 9) && (state === 2 || state === 103);
  for (const r of refreshes) {
    if (r.round > currentRound) showPreview = false;
    if (r.round !== currentRound) continue;
    if (!latest || r.seq >= latest.seq) latest = r;
  }
  if (!latest || !latest.goods?.length) return out;

  const boughtSlots = new Set<number>();
  for (const b of buys ?? []) {
    if (b.round === latest.round && b.seq === latest.seq) {
      boughtSlots.add(b.slot);
    }
  }

  for (const g of latest.goods) {
    if (boughtSlots.has(g.slot)) continue;
    const entry = resolver.chessByIdent(g.chess, owner);
    if (showPreview) {
      preview.push({
        kind: "preview",
        slot: g.slot,
        charId: entry.charId,
        name: entry.charId && !entry.name.startsWith("chess_") ? entry.name : "未识别",
        price: g.price,
        count: 1,
        equipment: entry.item,
        frozen: g.frozen,
        golden: entry.golden,
      });
    }
    if (!entry.charId) continue;
    const prev = byChar.get(entry.charId);
    if (!prev) {
      byChar.set(entry.charId, {
        charId: entry.charId,
        count: 1,
        minPrice: g.price,
        frozen: Boolean(g.frozen),
      });
    } else {
      prev.count += 1;
      if (g.price < prev.minPrice) prev.minPrice = g.price;
      if (g.frozen) prev.frozen = true;
    }
  }
  preview.sort((a, b) => a.slot - b.slot);
  return out;
}

function memberStatusOf(
  owned: LineupOwnedInfo | null,
  wantElite?: boolean,
): LineupMemberTrackStatus {
  if (!owned || owned.total <= 0) return "missing";
  if (wantElite) return owned.elite > 0 ? "done" : "partial";
  return "done";
}

/** 计算一套预设在当前实时对局中的追牌与商店出货高亮状态（ADR-0247 §3、ADR-0248、ADR-0249） */
export function trackLineupProgress(
  preset: LineupPreset,
  input: {
    owned: ReadonlyMap<string, LineupOwnedInfo>;
    /** 未读到当前回合持仓时不提示缺装。 */
    equipment?: ReadonlyMap<string, LineupEquipmentInfo>;
    shop: ReadonlyMap<string, LineupShopOffer>;
    bannedCharIds?: ReadonlySet<string> | null;
    stoppedCharIds?: ReadonlySet<string>;
    transitStopped?: boolean;
    active: boolean;
  },
): LineupProgress {
  const { owned, shop, bannedCharIds, active } = input;
  const members: Record<string, LineupMemberTrack> = {};
  const transit: Record<string, LineupMemberTrack> = {};
  const shopHitIds = new Set<string>();
  let transitShopHitCount = 0;
  let doneCount = 0;
  let totalCount = 0;

  function trackMember(m: LineupMember, stopAll = false): LineupMemberTrack {
    const own = active ? owned.get(m.charId) ?? null : null;
    const status = memberStatusOf(own, m.elite);
    const offer = active ? shop.get(m.charId) ?? null : null;
    const stopped = stopAll || Boolean(input.stoppedCharIds?.has(m.charId));
    return {
      charId: m.charId,
      status,
      owned: own,
      stopped,
      inShop: Boolean(offer && !stopped && !bannedCharIds?.has(m.charId) && status !== "done"),
      shop: offer,
    };
  }

  const needs = new Map<string, Pick<LineupEquipmentTrack, "itemId" | "priority" | "targets">>();
  function addEquipment(items?: LineupEquipment[], target?: string) {
    if (!items?.length || (target && bannedCharIds?.has(target))) return;
    for (const { itemId, priority } of items) {
      let need = needs.get(itemId);
      if (!need) {
        need = { itemId, priority: false, targets: [] };
        needs.set(itemId, need);
      }
      if (priority) need.priority = true;
      if (target && !need.targets.includes(target)) need.targets.push(target);
    }
  }

  addEquipment(preset.equipment);
  for (const m of preset.members) {
    const track = trackMember(m);
    members[m.charId] = track;
    addEquipment(m.equipment, m.charId);
    if (track.inShop) shopHitIds.add(m.charId);
    if (!bannedCharIds?.has(m.charId)) {
      totalCount += 1;
      if (track.status === "done") doneCount += 1;
    }
  }

  const groups: LineupGroupTrack[] = preset.memberGroups.map((g) => {
    const need = Math.min(g.members.length, Math.max(1, g.need));
    let got = 0;
    let ownedCount = 0;
    const gMap: Record<string, LineupMemberTrack> = {};
    for (const m of g.members) {
      const track = trackMember(m);
      gMap[m.charId] = track;
      if (bannedCharIds?.has(m.charId)) continue;
      if (track.owned && track.owned.total > 0) ownedCount += 1;
      if (track.status === "done") got += 1;
    }
    const done = active && got >= need;
    for (const m of g.members) {
      const track = gMap[m.charId];
      if (!done || track.owned) addEquipment(m.equipment, m.charId);
      // 组已凑齐后仅提醒已持有但待精锐的成员
      if (done && track.status !== "partial") track.inShop = false;
      if (track.inShop) shopHitIds.add(track.charId);
    }
    if (g.members.length > 0) {
      totalCount += 1;
      if (done) doneCount += 1;
    }
    return { need, got, ownedCount, done, members: gMap };
  });

  for (const m of preset.transitMembers) {
    const track = trackMember(m, input.transitStopped);
    transit[m.charId] = track;
    if (track.inShop) transitShopHitCount += 1;
    if (!input.transitStopped) addEquipment(m.equipment, m.charId);
  }

  const inventory = active ? input.equipment : undefined;
  const equipment = [...needs.values()].sort(byEquipmentPriority).map((need): LineupEquipmentTrack => {
    const { itemId, targets } = need;
    const stock = inventory?.get(itemId) ?? { owned: 0, used: 0, carriers: [], usedOn: [] };
    const needed = Math.max(1, targets.length);
    const pending = targets.filter((id) => !stock.carriers.includes(id) && !stock.usedOn.includes(id));
    // 已持有的装备可以换人，消耗品则只能满足实际使用过的目标；通用需求与指定需求共用一件。
    const applied = targets.length ? targets.filter((id) => stock.usedOn.includes(id)).length : stock.used;
    const missing = inventory !== undefined && stock.owned + applied < needed;
    const stopped = Boolean(input.stoppedCharIds?.has(itemId));
    const offer = active ? shop.get(itemId) ?? null : null;
    return {
      ...need, ...stock, needed, pending, missing, stopped,
      inShop: Boolean(offer && missing && !stopped),
      shop: offer,
    };
  });

  return {
    active,
    members,
    groups,
    transit,
    equipment,
    doneCount,
    totalCount,
    shopHitCount: shopHitIds.size,
    transitShopHitCount,
  };
}

/** 沿用实况窗的在售判断。优先装备与必要干员同级，候选装备与普通干员同级。 */
export function lineupShopTargets(
  preset: LineupPreset,
  progress: LineupProgress,
  charName: (charId: string) => string,
): LineupShopTarget[] {
  const targets = new Map<string, LineupShopTarget>();
  function add(track: LineupMemberTrack | LineupEquipmentTrack, kind: LineupShopTarget["kind"]) {
    const equipment = "itemId" in track;
    const id = equipment ? track.itemId : track.charId;
    if (!track.inShop || !track.shop || targets.has(id)) return;
    targets.set(id, {
      name: charName(id),
      price: track.shop.minPrice,
      count: track.shop.count,
      kind,
      ...(equipment ? { equipment: true } : {}),
    });
  }
  for (const m of preset.members) {
    if (m.required) add(progress.members[m.charId], "required");
  }
  for (const track of progress.equipment) {
    if (track.priority) add(track, "required");
  }
  for (const track of Object.values(progress.members)) add(track, "normal");
  for (const group of progress.groups) {
    for (const track of Object.values(group.members)) add(track, "normal");
  }
  for (const track of progress.equipment) {
    if (!track.priority) add(track, "normal");
  }
  for (const track of Object.values(progress.transit)) add(track, "transit");
  return [...targets.values()];
}

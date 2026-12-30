import type { HudState, ObsStatus, RouteOverlayState, SelfCheck } from "./api";
import { groupChess, isChessRowBannedByBonds } from "./chessDex";
import type { HudRun } from "./hudModel";
import { normalizeLineupPresets, type LineupPreset } from "./lineupModel";
import type { LiveRounds, NetBannedUnit, NetState, Records } from "./liveRounds";
import type { Config } from "./types";
import type { ChessesFile } from "@kit/dataTypes";

/**
 * 纯浏览器预览（没有 Tauri internals 且非 OBS 浏览器源时）。
 *
 * 解决两件事：
 *   1. 在 Linux 或无 Tauri 壳子的开发环境下，直接 `pnpm dev` 打开 `?window=hud-info`、
 *      `?window=hud-lineup` 与 `?window=hud` 预览信息窗、阵容窗与战斗窗；
 *   2. 通过 `localStorage` + `BroadcastChannel` 持久化与跨标签页实时同步预设阵容和实况外观，
 *      在 Windows 桌面 Tauri（有 `__TAURI_INTERNALS__`）与 OBS 浏览器源（`__SPH_OBS__`）中完全不介入。
 */

const STORAGE_KEY = "sph_preview_config_v1";
const CHANNEL_NAME = "sph-preview-bus";

export function isPreviewRuntime(): boolean {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; __SPH_OBS__?: boolean };
  return w.__SPH_OBS__ !== true && !("__TAURI_INTERNALS__" in window);
}

/** 纯浏览器预览里的窗口 label（`?window=hud-info` 看信息窗，默认实况窗）；拿不到就按实况窗算 */
export function previewLabel(): string {
  try {
    return new URLSearchParams(window.location.search).get("window") ?? "hud";
  } catch {
    return "hud";
  }
}

/** 预览开箱演示阵容：展示 T0~T2 梯度、盟约任选组、干员任选组、上限降档与 Ban 位排除 */
const DEMO_LINEUPS: LineupPreset[] = [
  {
    id: "demo_siracusa_kjerag",
    name: "叙谢双核",
    tier: "T0",
    requiredBonds: ["siracusaShip"],
    requireBannedBonds: [],
    requireBannedChars: [],
    avoidBossIds: [],
    avoidEnemyTypes: [],
    bondGroups: [],
    members: [
      { charId: "char_1038_whitw2", required: true, elite: true },
      { charId: "char_4065_judge", required: true, elite: true },
      { charId: "char_4037_demetr" },
      { charId: "char_358_lisa" },
      { charId: "char_427_vigil" },
      { charId: "char_1045_svash2" },
    ],
    memberGroups: [],
    transitMembers: [],
    ceilingRules: [
      {
        id: "ceil_kjerag",
        bondIds: ["kjeragShip"],
        charIds: ["char_1045_svash2"],
        match: "any",
        drop: 1,
        note: "无谢拉格转纯叙拉古，高阶抓铃兰与贝洛内补输出",
      },
    ],
    ceilingCombine: "sum",
    bandIds: ["band_siracusa", "band_gain"],
    notes:
      "1-4 回合抓伺夜、忍冬、复奏叠叙拉古层数稳血。\n5 回合升本找斥罪与贝洛内，后期追荒芜拉普兰德精锐；若谢拉格被禁则放弃谢拉格挂件转 6 叙拉古。",
  },
  {
    id: "demo_yan_raid",
    name: "炎·突袭速攻",
    tier: "T1",
    requiredBonds: ["yanShip"],
    requireBannedBonds: ["kazimierzShip"],
    requireBannedChars: [],
    avoidBossIds: [],
    avoidEnemyTypes: ["REFLECTION"],
    bondGroups: [{ need: 1, bondIds: ["raidShip", "preciShip"] }],
    members: [
      { charId: "char_1040_blaze2", required: true, elite: true },
      { charId: "char_2025_shu", required: true, elite: true },
      { charId: "char_322_lmlee" },
      { charId: "char_2026_yu" },
    ],
    memberGroups: [
      {
        need: 1,
        required: true,
        members: [{ charId: "char_4222_taraxa" }, { charId: "char_325_bison" }],
      },
    ],
    transitMembers: [],
    ceilingRules: [],
    ceilingCombine: "sum",
    bandIds: ["band_yan", "band_yan2"],
    notes:
      "前期留炎低阶棋子尽快开 3 炎叠层，中期补余与老鲤稳住经济，高阶追烛煌与黍精锐成型。",
  },
  {
    id: "demo_egir",
    name: "阿戈尔深海稳血",
    tier: "T2",
    requiredBonds: ["egirShip"],
    requireBannedBonds: [],
    requireBannedChars: [],
    avoidBossIds: [],
    avoidEnemyTypes: [],
    bondGroups: [],
    members: [
      { charId: "char_1012_skadi2", required: true, elite: true },
      { charId: "char_4145_ulpia", required: true, elite: true },
      { charId: "char_474_glady" },
      { charId: "char_1023_ghost2" },
    ],
    memberGroups: [],
    transitMembers: [],
    ceilingRules: [],
    ceilingCombine: "sum",
    bandIds: ["band_egir", "band_clementia"],
    notes:
      "前中期优先歌蕾蒂娅 + 幽灵鲨稳住正面阻挡，后期补乌尔比安与浊心斯卡蒂拉高承伤与爆发上限。",
  },
  {
    id: "demo_victoria",
    name: "维多利亚速推",
    tier: "T0",
    requiredBonds: ["victoriaShip"],
    requireBannedBonds: [],
    requireBannedChars: [],
    avoidBossIds: [],
    avoidEnemyTypes: [],
    bondGroups: [],
    members: [
      { charId: "char_1019_siege2", required: true, elite: true },
      { charId: "char_1042_phatm2", required: true },
      { charId: "char_4072_ironmn" },
      { charId: "char_1034_jesca2" },
    ],
    memberGroups: [],
    transitMembers: [],
    ceilingRules: [],
    ceilingCombine: "sum",
    bandIds: ["band_victoria"],
    notes: "维多利亚开局快速滚雪球，中后期补维娜与酒神成型。",
  },
];

const DEMO_BANNED_BONDS = [
  "kjeragShip",
  "victoriaShip",
  "kazimierzShip",
  "ursusShip",
  "iberiaShip",
  "preciShip",
  "skillfulShip",
  "steadShip",
  "visiShip",
  "miraShip",
];

const DEMO_RUN: HudRun = {
  round: 4,
  bossId: "boss_1",
  battlefieldNo: "03",
  enemyTypes: ["FLY", "TIMES", "ELEMENT"],
  bannedBonds: [...DEMO_BANNED_BONDS],
  bountyKeys: [],
  battleSig: "preview-sig",
};

function defaultConfig(): Config {
  return {
    alwaysOnTop: true,
    hudRun: { ...DEMO_RUN, enemyTypes: [...DEMO_RUN.enemyTypes], bannedBonds: [...DEMO_RUN.bannedBonds] },
    hudPos: null,
    hudLineupPos: null,
    hudInfoPos: null,
    hudInfoSize: null,
    liveWidth: 320,
    liveCards: null,
    liveAppearance: null,
    lineups: JSON.parse(JSON.stringify(DEMO_LINEUPS)) as LineupPreset[],
    lineupScoreMode: false,
    hotkeys: null,
    act3StageCalibrations: null,
    chessBonus: {},
    recordOutputTotal: false,
    infoExitConfirm: true,
    obsEnabled: false,
    obsPort: 17310,
  };
}

let cachedConfig: Config | null = null;

function loadPreviewConfig(): Config {
  if (cachedConfig) return cachedConfig;
  const base = defaultConfig();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Config>;
      cachedConfig = {
        ...base,
        ...parsed,
        lineups:
          parsed.lineups !== undefined
            ? normalizeLineupPresets(parsed.lineups)
            : base.lineups,
      };
      return cachedConfig;
    }
  } catch {
    /* 损坏的 localStorage 忽略并退回默认 */
  }
  cachedConfig = base;
  return cachedConfig;
}

function savePreviewConfig(next: Config): void {
  cachedConfig = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* 无痕模式或配额不足时仅存内存 */
  }
}

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
let channel: BroadcastChannel | null = null;

function emitLocal(event: string, payload: unknown): void {
  const set = listeners.get(event);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn(payload);
    } catch (e) {
      console.error(`[preview] ${event}`, e);
    }
  }
}

function ensureChannel(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  channel = new BroadcastChannel(CHANNEL_NAME);
  if (previewLabel() === "hud" || previewLabel() === "hud-lineup") {
    window.addEventListener("pagehide", () => {
      void previewInvoke(previewLabel() === "hud" ? "hide_route_overlay" : "set_shop_overlay");
    });
  }
  channel.onmessage = (ev: MessageEvent<{ event?: string; payload?: unknown }>) => {
    const data = ev.data;
    if (!data?.event) return;
    if (data.event === "hud-state") Object.assign(PREVIEW_HUD_STATE, data.payload);
    // 覆盖层只同步当前画面，不读写预览配置。晚开的覆盖页向阵容页或实况页补取快照。
    if (data.event === "route-overlay-request") {
      if (previewLabel() === "hud-lineup" || previewLabel() === "hud") broadcast("route-overlay", previewOverlay);
      return;
    }
    if (data.event === "route-overlay") {
      previewOverlay = data.payload as RouteOverlayState;
      emitLocal(data.event, previewOverlay);
      return;
    }
    const cfg = loadPreviewConfig();
    if (data.event === "lineups-updated") cfg.lineups = normalizeLineupPresets(data.payload);
    if (data.event === "lineup-score-mode") cfg.lineupScoreMode = data.payload === true;
    if (data.event === "live-appearance") cfg.liveAppearance = (data.payload as Config["liveAppearance"]) ?? null;
    if (data.event === "live-layout" && data.payload && typeof data.payload === "object") {
      const p = data.payload as { width?: number | null; cards?: Config["liveCards"] };
      cfg.liveWidth = p.width ?? null;
      cfg.liveCards = p.cards ?? null;
    }
    emitLocal(data.event, data.payload);
  };
  return channel;
}

function broadcast(event: string, payload: unknown): void {
  emitLocal(event, payload);
  try {
    ensureChannel()?.postMessage({ event, payload });
  } catch {
    /* ignore */
  }
}

let cachedDemoBannedUnits: NetBannedUnit[] | null = null;
let cachedDemoRecords: Records | null = null;
let pendingDemoData: Promise<{ bannedUnits: NetBannedUnit[]; records: Records | null }> | null = null;

async function resolveDemoPreviewData(): Promise<{
  bannedUnits: NetBannedUnit[];
  records: Records | null;
}> {
  if (cachedDemoBannedUnits) {
    return { bannedUnits: cachedDemoBannedUnits, records: cachedDemoRecords };
  }
  if (!pendingDemoData) {
    pendingDemoData = (async () => {
      const fallback: NetBannedUnit[] = [
        { bondId: "kjeragShip", chessIdentifiers: [9001] },
        { bondId: "victoriaShip", chessIdentifiers: [9002] },
      ];
      try {
        const res = await fetch("/data/autochess_chesses.json");
        if (!res.ok) return { bannedUnits: fallback, records: null };
        const file = (await res.json()) as ChessesFile;
        const rows = groupChess(file.charChesses ?? []);
        const bannedSet = new Set<string>(DEMO_BANNED_BONDS);
        const byBond = new Map<string, number[]>();
        for (const bid of DEMO_BANNED_BONDS) byBond.set(bid, []);
        for (const row of rows) {
          if (!isChessRowBannedByBonds(row, bannedSet)) continue;
          const bondId =
            row.pieces[0]?.bondIds.find((b) => bannedSet.has(b)) ?? DEMO_BANNED_BONDS[0];
          const bucket = byBond.get(bondId) ?? [];
          for (const p of row.pieces) {
            if (typeof p.identifier === "number") bucket.push(p.identifier);
          }
          byBond.set(bondId, bucket);
        }
        const out: NetBannedUnit[] = [];
        for (const [bondId, idents] of byBond) {
          const uniq = [...new Set(idents)];
          if (bondId === "kjeragShip" && !uniq.includes(9001)) uniq.push(9001);
          if (bondId === "victoriaShip" && !uniq.includes(9002)) uniq.push(9002);
          out.push({ bondId, chessIdentifiers: uniq });
        }

        // 构造演示用的我方场上 / 备战区棋子与 R4 当前备战商店货位（展示 ADR-0247 追牌与商店高亮）
        const findPiece = (charId: string, golden: boolean) =>
          (file.charChesses ?? []).find((c) => c.charId === charId && Boolean(c.isGolden) === golden) ??
          (file.charChesses ?? []).find((c) => c.charId === charId) ??
          null;
        const vigil = findPiece("char_427_vigil", false); // 伺夜：已上阵 -> done ✓
        const lisa = findPiece("char_358_lisa", false); // 铃兰：在备战区 -> done ✓
        const judge = findPiece("char_4065_judge", false); // 斥罪：初始态已持有，目标精锐 -> partial ×1 + 商店在售 -> 店
        const lappland = findPiece("char_1038_whitw2", false); // 荒芜拉普兰德：未持有，商店在售 -> 店
        const demetr = findPiece("char_4037_demetr", false); // 贝洛内：商店已买走（演示扣槽）

        const demoChess = [
          vigil ? { id: vigil.chessId, pos: 262152, posKnown: true, kind: 0, inst: 101 } : null,
          lisa ? { id: lisa.chessId, pos: -1, posKnown: true, kind: 0, inst: 102 } : null,
          judge ? { id: judge.chessId, pos: 262153, posKnown: true, kind: 0, inst: 103 } : null,
        ].filter((x): x is NonNullable<typeof x> => Boolean(x));

        const demoGoods = [
          lappland && typeof lappland.identifier === "number"
            ? { slot: 0, chess: lappland.identifier, price: 6, frozen: false }
            : null,
          judge && typeof judge.identifier === "number"
            ? { slot: 1, chess: judge.identifier, price: 5, frozen: true }
            : null,
          demetr && typeof demetr.identifier === "number"
            ? { slot: 2, chess: demetr.identifier, price: 5, frozen: false }
            : null,
        ].filter((x): x is NonNullable<typeof x> => Boolean(x));

        const demoBuys =
          demetr && typeof demetr.identifier === "number"
            ? [{ round: 4, seq: 3, slot: 2, isSpecial: false, chess: demetr.identifier, price: 5 }]
            : [];

        const records: Records = {
          selfIndex: 1,
          players: [
            {
              index: 1,
              name: "预览博士",
              band: "band_siracusa",
              hp: 25,
              shopLv: 4,
              chess: demoChess,
              bonds: [],
              rounds: [{ round: 4, chess: demoChess, bonds: [], shopLv: 4 }],
              escaped: [],
              online: true,
            },
          ],
          escapes: [],
          bounties: [],
          picks: [],
          shopRefreshes: demoGoods.length
            ? [
                {
                  round: 4,
                  seq: 3,
                  level: 4,
                  coin: 12,
                  upgradePrice: 8,
                  refreshPrice: 2,
                  goodsType: 0,
                  freeRefreshCnt: 0,
                  specialRefresh: false,
                  goods: demoGoods,
                },
              ]
            : [],
          shopBuys: demoBuys,
          shopSells: [],
        };

        cachedDemoBannedUnits = out;
        cachedDemoRecords = records;
        return { bannedUnits: out, records };
      } catch {
        return { bannedUnits: fallback, records: null };
      }
    })();
  }
  return pendingDemoData;
}

async function demoNetState(): Promise<NetState> {
  const custom = (window as unknown as { __SPH_PREVIEW_NET__?: NetState }).__SPH_PREVIEW_NET__;
  if (custom) return custom;
  const { bannedUnits } = await resolveDemoPreviewData();
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    running: true,
    bounty: null,
    scene: {
      modeId: "mode_multi_abyss",
      stageId: "act3autochess_m03",
      bossId: "boss_1",
      hiddenBossId: "boss_8",
      stageSeed: 20261224,
      selfIndex: 1,
      bannedBonds: [...DEMO_BANNED_BONDS],
      enemyTypes: ["FLY", "TIMES", "ELEMENT"],
      players: [
        {
          index: 1,
          uid: "100001",
          bandId: "band_siracusa",
          nick: "预览博士",
          bannedUnits,
          diy: [],
        },
      ],
      state: 3,
      round: 4,
      gotAt: nowSec - 15,
      src: "preview",
    },
    stats: {
      frames: 12,
      syncs: 1,
      streams: 1,
      pkts: 64,
      ours: 1,
      lastError: "",
      lastStream: "preview",
      bound: "loopback",
      bountySyncs: 0,
    },
    port: 6101,
    endedAt: 0,
  };
}

async function demoLiveRounds(): Promise<LiveRounds> {
  const custom = (window as unknown as { __SPH_PREVIEW_LIVE__?: LiveRounds }).__SPH_PREVIEW_LIVE__;
  if (custom) return custom;
  const { records } = await resolveDemoPreviewData();
  return {
    phase: "live",
    running: true,
    elevated: true,
    pid: 12345,
    classAddr: null,
    scannedMs: 18,
    rounds: {
      "1": [{ key: "enemy_1010_demon_2", count: 4, action: 1, type: 1 }],
      "2": [{ key: "enemy_1010_demon_2", count: 5, action: 1, type: 2 }],
      "3": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 3 }],
      "4": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 4 }],
      "5": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 1 }],
      "6": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 2 }],
      "7": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 3 }],
      "8": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 1 }],
      "9": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 4 }],
      "10": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 1 }],
      "11": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 2 }],
      "12": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 3 }],
      "13": [{ key: "enemy_1010_demon_2", count: 6, action: 1, type: 4 }],
      "14": [{ key: "enemy_9013_acstmk", count: 1, action: 1, type: 1 }],
      "15": [{ key: "enemy_9013_acstmk", count: 1, action: 1, type: 1 }],
    },
    status: {
      state: 3,
      round: 4,
      forceEnd: Math.floor(Date.now() / 1000) + 45,
      players: [{ uid: 1, hp: 25, shopLv: 3, finish: false, connect: true, state: 1 }],
      escaped: 0,
      selfTotal: 0,
      selfKilled: 0,
      selfEscaped: 0,
      addr: "0x0",
      chain: true,
    },
    scene: {
      modeId: "mode_multi_abyss",
      bossId: "boss_1",
      hiddenBossId: "boss_8",
      stageSeed: 20261224,
      selfIndex: 1,
      bannedBonds: [...DEMO_BANNED_BONDS],
      addr: "0x0",
    },
    bounty: null,
    battlefield: "03",
    records,
    session: {
      startedAt: Math.floor(Date.now() / 1000) - 180,
      endedAt: 0,
      phase: "备战",
      saved: null,
      seed: 20261224,
    },
    season: {
      state: "ok",
      expectedAct: "act3autochess",
      dataVersion: "preview",
      observedActs: ["act3autochess"],
      detail: "浏览器预览模式",
    },
    lobbyPlayers: null,
    enemyStats: [],
    enemyStatsRound: null,
    enemyStatsAt: 0,
    endedSeq: 0,
    error: null,
    note: "浏览器预览模式",
  };
}

const PREVIEW_HUD_STATE: HudState = {
  visible: true,
  infoVisible: true,
  lineupVisible: true,
  lineupEditing: false,
  liveWanted: true,
  gameRunning: true,
  gameForeground: true,
  selfForeground: true,
  selfFromGame: true,
  hotkeyToggle: true,
  trayOk: true,
};

const PREVIEW_SELF_CHECK: SelfCheck = {
  appVersion: "0.2.4-preview",
  build: { commit: "preview", time: "local" },
  gameBuild: {
    state: "ok",
    expectedVersion: "preview",
    expectedMetadataBytes: 0,
    expectedAssemblyBytes: 0,
    actualMetadataBytes: 0,
    actualAssemblyBytes: 0,
    detail: "浏览器预览模式",
  },
  season: {
    state: "ok",
    expectedAct: "act3autochess",
    dataVersion: "preview",
    observedActs: ["act3autochess"],
    detail: "浏览器预览模式",
  },
  webview2: "Browser",
  net: { frames: 12, syncs: 1 },
  netRunning: true,
  netInboundBlocked: false,
  visible: true,
  hotkeyToggle: true,
  foregroundFullscreen: false,
  infoVisible: true,
  liveWanted: true,
  gameRunning: true,
  gameForeground: true,
  selfForeground: true,
  selfFromGame: true,
  trayOk: true,
};

const PREVIEW_OBS: ObsStatus = {
  enabled: false,
  port: 17310,
  running: false,
  error: null,
  url: "http://127.0.0.1:17310/",
};

const EMPTY_OVERLAY: RouteOverlayState = { visible: false, payload: null, shop: [], rect: null };
let previewOverlay = EMPTY_OVERLAY;

export async function previewInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (cmd.startsWith("webdav_")) throw new Error("WebDAV 备份仅桌面版可用");
  const cfg = loadPreviewConfig();
  switch (cmd) {
    case "get_config":
      return JSON.parse(JSON.stringify(cfg)) as T;
    case "save_config": {
      const next = (args?.config ?? cfg) as Config;
      savePreviewConfig({ ...cfg, ...next, lineups: cfg.lineups, lineupScoreMode: cfg.lineupScoreMode });
      return undefined as T;
    }
    case "hud_run_snapshot":
      return (cfg.hudRun ?? null) as T;
    case "save_hud_run": {
      const run = (args?.run ?? null) as HudRun | null;
      cfg.hudRun = run;
      savePreviewConfig(cfg);
      if (run) broadcast("hud-run", run);
      return undefined as T;
    }
    case "save_lineups": {
      const lineups = normalizeLineupPresets(args?.lineups);
      cfg.lineups = lineups;
      savePreviewConfig(cfg);
      broadcast("lineups-updated", lineups);
      return undefined as T;
    }
    case "save_lineup_score_mode": {
      cfg.lineupScoreMode = args?.enabled === true;
      savePreviewConfig(cfg);
      broadcast("lineup-score-mode", cfg.lineupScoreMode);
      return undefined as T;
    }
    case "save_live_layout": {
      const layout = (args?.layout ?? {}) as { width?: number | null; cards?: Config["liveCards"] };
      if ("width" in layout) cfg.liveWidth = layout.width ?? null;
      if ("cards" in layout) cfg.liveCards = layout.cards ?? null;
      savePreviewConfig(cfg);
      broadcast("live-layout", { width: cfg.liveWidth ?? null, cards: cfg.liveCards ?? null });
      return undefined as T;
    }
    case "save_live_appearance": {
      cfg.liveAppearance = (args?.appearance as Config["liveAppearance"]) ?? null;
      savePreviewConfig(cfg);
      broadcast("live-appearance", cfg.liveAppearance);
      return undefined as T;
    }
    case "save_chess_bonus": {
      cfg.chessBonus = (args?.bonus as Record<string, number>) ?? {};
      savePreviewConfig(cfg);
      broadcast("chess-bonus", cfg.chessBonus);
      return undefined as T;
    }
    case "hud_set_hotkeys": {
      cfg.hotkeys = (args?.hotkeys as Config["hotkeys"]) ?? null;
      savePreviewConfig(cfg);
      broadcast("hotkeys", cfg.hotkeys);
      return undefined as T;
    }
    case "hotkey_state":
      return { toggle: true, shot: true } as T;
    case "hud_set_lineup":
      PREVIEW_HUD_STATE.lineupVisible = args?.visible === true;
      PREVIEW_HUD_STATE.lineupEditing = args?.editing === true;
      broadcast("hud-state", { ...PREVIEW_HUD_STATE });
      return { ...PREVIEW_HUD_STATE } as T;
    case "hud_set_live":
      PREVIEW_HUD_STATE.liveWanted = PREVIEW_HUD_STATE.visible = args?.visible === true;
      broadcast("hud-state", { ...PREVIEW_HUD_STATE });
      return { ...PREVIEW_HUD_STATE } as T;
    case "hud_state":
    case "hud_hide_info":
      return { ...PREVIEW_HUD_STATE } as T;
    case "rounds_state":
    case "rounds_start":
    case "rounds_stop":
      return (await demoLiveRounds()) as T;
    case "net_state":
    case "net_start":
    case "net_stop":
      return (await demoNetState()) as T;
    case "self_check":
      return PREVIEW_SELF_CHECK as T;
    case "obs_status":
    case "obs_set":
      return PREVIEW_OBS as T;
    case "history_list":
      return { dir: "", count: 0, items: [] } as T;
    case "route_overlay_state":
      if (previewLabel() === "hud-overlay") ensureChannel()?.postMessage({ event: "route-overlay-request" });
      return previewOverlay as T;
    case "show_route_overlay":
    case "hide_route_overlay":
    case "set_shop_overlay": {
      const width = Math.round(window.innerWidth * window.devicePixelRatio);
      const height = Math.round(window.innerHeight * window.devicePixelRatio);
      let { payload, shop } = previewOverlay;
      let warning: string | null = null;
      if (cmd === "set_shop_overlay") {
        const items = args?.items as RouteOverlayState["shop"] | null;
        const fullscreen = window.innerWidth === screen.width && window.innerHeight === screen.height;
        if (items !== null && !fullscreen && (width !== 1920 || height !== 1080)) {
          warning = `游戏内提醒暂停 · ${width}×${height}，需 1920×1080 或无边框全屏`;
        }
        shop = warning ? [] : items ?? [];
      } else {
        payload = cmd === "show_route_overlay" ? args?.payload as RouteOverlayState["payload"] : null;
      }
      const visible = !!payload || shop.length > 0;
      previewOverlay = { visible, payload, shop, rect: visible ? { x: 0, y: 0, width, height } : null };
      broadcast("route-overlay", previewOverlay);
      return (cmd === "set_shop_overlay" ? warning : previewOverlay) as T;
    }
    case "camera_position_type":
      return 5 as T; // 演示 R4 正在备战商店
    case "camera_pose":
    case "camera_age":
    case "camera_projection_state":
      return null as T;
    default:
      return undefined as T;
  }
}

export function previewListen<T>(
  event: string,
  handler: (e: { payload: T }) => void,
): Promise<() => void> {
  ensureChannel();
  const wrapped: Listener = (payload) => handler({ payload: payload as T });
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(wrapped);
  return Promise.resolve(() => {
    listeners.get(event)?.delete(wrapped);
  });
}

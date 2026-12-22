// 公开隔离版（public）策略说明书：仅保留通用研究方法与纯教学示例 DEMO_MA；不含任何私有策略实现或参数。
export type StrategyId = 'DEMO_MA';
export type DocTabId = 'PROJECT' | StrategyId;

export interface StrategyDoc {
  kind: 'strategy';
  id: StrategyId;
  title: string;
  version: string;
  shortTag: string;
  roleBadge: string;
  oneLiner: string;
  universe: string;
  signalLogic: string;
  positionAndRisk: string;
  executionCadence: string;
  fitRegime: string;
  researchConclusion: string;
}

export interface ProjectDoc {
  kind: 'project';
  id: 'PROJECT';
  title: string;
  version: string;
  shortTag: string;
  roleBadge: string;
  oneLiner: string;
  positioning: string;
  framework: { id: StrategyId; name: string; tag: string; role: string }[];
  disciplines: { title: string; detail: string }[];
  scopeNote: string;
}

export interface BenchmarkDoc {
  kind: 'benchmark';
  id: 'BH' | 'B_CASH' | 'B_NASDAQ';
  title: string;
  shortTag: string;
  roleBadge: string;
  oneLiner: string;
  detail: string;
}

export type DocEntry = StrategyDoc | ProjectDoc | BenchmarkDoc;

export const PROJECT_DOC: ProjectDoc = {
  kind: 'project',
  id: 'PROJECT',
  title: 'ETF Quant Lab · 项目与研究方法说明',
  version: 'v0.1.0',
  shortTag: 'ETF 量化复盘与方法论',
  roleBadge: '项目总览 · 方法论与纪律',
  oneLiner: '把 ETF 量化回测结果做成可审计、可回放、可追溯的研究终端：不接券商、不做实盘，只如实呈现证据。',
  positioning:
    '本平台面向 ETF 多资产量化策略的研究与复盘：一处看策略收益与回撤，一处看 K 线与买卖轨迹，另一处看当日持仓、订单、回合与归因。公开隔离版仅内置纯教学示例 DEMO_MA 与外部受信任 .py 策略。',
  framework: [
    {
      id: 'DEMO_MA',
      name: 'DEMO_MA · 双均线示例',
      tag: '纯教学示例',
      role: '用 MA5 / MA20 双均线演示 Strategy SDK v1 的完整回测、账本与可视化流程；不构成任何投资建议。',
    },
  ],
  disciplines: [
    { title: '次日开盘成交', detail: '收盘形成信号、下一交易日开盘执行；使用日线开盘原价撮合，不虚构分钟成交时刻。' },
    { title: '显式交易成本', detail: '每笔成交计佣金 ¥0.30，买卖均计单边滑点 0.10%，在独立账本中单独列示。' },
    { title: '防前视与盲盘回放', detail: '盲盘模式下所有行情、指标、净值、回撤与订单仅使用截止日及之前的数据重新计算。' },
    { title: '独立账本重建', detail: '现金、持仓、权益按逐日现金流、成交与除权除息事件独立复算，并与引擎逐日结果核对。' },
    { title: '口径分列与可比性', detail: '不同区间、成本假设与数据快照分列展示；只有口径一致才同图对比。' },
    { title: '可追溯与可复现', detail: '每次运行保留输入哈希与结果清单；不连接任何交易接口。' },
  ],
  scopeNote:
    '说明：本说明书仅阐明通用研究纪律与教学示例，不构成投资建议；历史或演示数据均不代表未来收益。公开隔离版不包含任何实战预设策略。',
};

export const STRATEGY_DOCS: Record<StrategyId, StrategyDoc> = {
  DEMO_MA: {
    kind: 'strategy',
    id: 'DEMO_MA',
    title: 'DEMO_MA · 双均线示例',
    version: 'v1.0.0',
    shortTag: '纯教学演示·双均线',
    roleBadge: '公开教学示例',
    oneLiner: '在两只示例 ETF（510300 与 518880）之间按 MA5 / MA20 双均线做简单切换，用于演示 Strategy SDK v1 接口。',
    universe: '示例标的池仅 2 只：510300（沪深300ETF）与 518880（黄金ETF）。',
    signalLogic: '计算 510300 的 MA5 与 MA20：MA5 位于 MA20 上方时持有风险示例资产；否则若 518880 的 MA5 不低于 MA20，则切换至防御示例资产；两者均走弱时空仓。',
    positionAndRisk: '示例仓位约 90% / 85%，保留少量现金缓冲；规则刻意保持简单，仅用于演示次日开盘执行、费用与账本核验流程。',
    executionCadence: '日频：收盘生成信号、次日开盘执行，显式计入佣金与滑点。',
    fitRegime: '仅作为教学演示；任何行情下都不代表可盈利策略或投资建议。',
    researchConclusion: '纯教学示例，用于验证 Strategy SDK v1、独立 worker 与独立账本链路；不参与任何投资决策。',
  },
};

export const BENCHMARK_DOCS: Record<BenchmarkDoc['id'], BenchmarkDoc> = {
  BH: {
    kind: 'benchmark', id: 'BH', title: '基准 · 宽基买入持有', shortTag: '买入持有基准', roleBadge: '研究基准',
    oneLiner: '区间起点一次性买入宽基并持有至期末，作为市场机会成本参照。',
    detail: '基准不做主动交易与择时；只有与策略采用同一区间、同一净值起点时，才展示相对强弱与超额指标。',
  },
  B_CASH: {
    kind: 'benchmark', id: 'B_CASH', title: '基准 · 现金持有', shortTag: '现金机会成本', roleBadge: '机会成本基准',
    oneLiner: '始终持有现金、不承担市场波动，用于衡量策略是否创造了超过现金的价值。',
    detail: '现金基准代表“什么都不做”的机会成本；不包含主动交易成本与择时收益。',
  },
  B_NASDAQ: {
    kind: 'benchmark', id: 'B_NASDAQ', title: '基准 · 海外科技', shortTag: '海外科技基准', roleBadge: '机会成本基准',
    oneLiner: '以海外科技资产作为机会成本参照，帮助判断跨市场配置是否值得。',
    detail: '仅作为机会成本参照，不视作可直接复制的实盘组合。',
  },
};

export const DOC_TABS: { id: DocTabId; label: string }[] = [
  { id: 'PROJECT', label: '项目总览' },
  { id: 'DEMO_MA', label: 'DEMO_MA 双均线示例' },
];

export function getDocById(id: string | null | undefined): DocEntry | null {
  if (!id) return null;
  if (id === 'PROJECT') return PROJECT_DOC;
  if (id === 'DEMO_MA') return STRATEGY_DOCS.DEMO_MA;
  if (id === 'BH' || id === 'B_CASH' || id === 'B_NASDAQ') return BENCHMARK_DOCS[id];
  return null;
}

export function resolveStrategyDoc(idOrName?: string | null): DocEntry | null {
  if (!idOrName) return null;
  const raw = String(idOrName).trim();
  if (!raw) return null;
  const q = raw.toUpperCase().replace(/[\s\-_·/（）()]+/g, '');
  if (!q) return null;
  if (/BCASH/.test(q) || /现金持有|现金基准/.test(raw)) return BENCHMARK_DOCS.B_CASH;
  if (/BNASDAQ/.test(q) || /纳指|纳斯达克/.test(raw)) return BENCHMARK_DOCS.B_NASDAQ;
  if (/^BH/.test(q) || /BENCH/.test(q) || /买入持有|沪深300/.test(raw)) return BENCHMARK_DOCS.BH;
  if (/DEMOMA/.test(q) || /双均线|教学示例/.test(raw)) return STRATEGY_DOCS.DEMO_MA;
  return null;
}

export function resolveDocTabId(idOrName?: string | null): DocTabId {
  const doc = resolveStrategyDoc(idOrName);
  if (doc && doc.kind === 'strategy') return doc.id;
  return 'PROJECT';
}

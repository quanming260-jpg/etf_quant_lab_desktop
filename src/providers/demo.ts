// demo 适配器：公网纯合成演示（dist-demo，完全离线，不发起任何 /api 请求）。
import type { AppProvider } from './types';
import { datasetFromPackage, validateImportObject } from '../lib/demo';
import { buildDemoPackage } from '../lib/demoData';

export function createDemoProvider(): AppProvider {
  const deny = async (what: string): Promise<never> => {
    throw new Error(`合成演示模式未提供${what}（静态演示不请求 /api）`);
  };
  return {
    id: 'demo',
    network: false,
    boot: async () => {
      const pkg = buildDemoPackage();
      const r = validateImportObject(pkg);
      if (!r.ok) throw new Error('演示数据生成失败');
      const ds = datasetFromPackage(r.pkg!, 'demo');
      const sel = { runId: ds.meta.runs[0]?.run_id || '', date: '', code: '', tf: 'day', adjust: 'raw', tradeSeq: null, roundId: null, source: 'init' };
      return { dataset: ds, sel };
    },
    loadRun: () => deny('该运行数据'),
    loadBars: () => deny('该标的行情'),
    loadIntraday: () => deny('分钟行情'),
    loadVerification: () => deny('行情核验结果'),
    loadIntradayVerification: () => deny('分钟线核验结果'),
    loadComparison: () => deny('多策略对比数据'),
    loadDivergence: () => deny('E2 分叉对照数据'),
  };
}

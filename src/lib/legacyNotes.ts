// 公开隔离版（public）中性说明：不包含任何已移除的私有策略名称、规则或历史业绩数字。
export const FROZEN_RUN_GROUP_LABEL = '研究运行记录';

export function compareNoteNonDesktop(): string {
  return '不同区间/成本/数据快照的策略分列展示，仅口径一致才同图比较';
}

export function compareSummaryOnlyNote(): string {
  return '';
}

export function compareSingleCorrNote(): string {
  return '当前仅有 1 条运行曲线：至少需要 2 条运行（例如再运行一个策略或用户脚本）才计算相关系数矩阵。';
}

export function seriesLineStyle(_x: { group?: string; id?: string }): { width: number; type: 'solid' | 'dashed' } {
  return { width: 1.2, type: 'solid' };
}

export function skipCrossSeries(_id: string): boolean {
  return false;
}

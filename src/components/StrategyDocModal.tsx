// 项目与策略结构化说明书：可复用卡片主体 <StrategyDocBody /> + 弹窗 <StrategyDocModal />
// 供「回测总览」「版本快照」「策略对比」联动展示；文案单一事实源见 src/lib/strategyDocs.ts。
import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../state/store';
import { DOC_TABS, PROJECT_DOC, getDocById, type BenchmarkDoc, type DocEntry, type StrategyDoc } from '../lib/strategyDocs';
import { cls } from '../lib/format';

const STRATEGY_FIELDS: { key: keyof Pick<StrategyDoc, 'universe' | 'signalLogic' | 'positionAndRisk' | 'executionCadence' | 'fitRegime' | 'researchConclusion'>; label: string }[] = [
  { key: 'universe', label: '标的池与资产覆盖' },
  { key: 'signalLogic', label: '核心选品与择时 / 轮动信号' },
  { key: 'positionAndRisk', label: '仓位分配与风控' },
  { key: 'executionCadence', label: '调仓 / 检查频率与成交假设' },
  { key: 'fitRegime', label: '适用行情与容易吃亏的行情' },
  { key: 'researchConclusion', label: '研究定位与结论' },
];

/** 结构化说明书卡片主体：策略 / 项目总览 / 基准 三种形态统一渲染，供弹窗与版本页复用 */
export const StrategyDocBody: React.FC<{ doc: DocEntry }> = ({ doc }) => {
  if (doc.kind === 'project') {
    return (
      <div className="doc-body" data-testid="strategy-doc-body" data-doc-id={doc.id} data-doc-kind="project">
        <div className="doc-hero">
          <div className="doc-title-row">
            <h3>{doc.title}</h3>
            <span className="tag gold">{doc.version}</span>
            <span className="doc-shorttag">{doc.shortTag}</span>
            <span className="tag dim">{doc.roleBadge}</span>
          </div>
          <div className="doc-oneliner">{doc.oneLiner}</div>
        </div>
        <section className="doc-section" data-field="positioning">
          <h4>项目定位</h4>
          <p>{doc.positioning}</p>
        </section>
        <section className="doc-section" data-field="framework">
          <h4>研究框架：三条主线，各司其职</h4>
          <div className="doc-grid">
            {doc.framework.map((f) => (
              <div key={f.id} className="doc-field" data-framework={f.id}>
                <div className="doc-fw-head"><b>{f.name}</b><span className="doc-shorttag">{f.tag}</span></div>
                <p>{f.role}</p>
              </div>
            ))}
          </div>
        </section>
        <section className="doc-section" data-field="disciplines">
          <h4>回测纪律：先保证不骗自己，再谈收益</h4>
          <div className="doc-grid">
            {doc.disciplines.map((d) => (
              <div key={d.title} className="doc-field">
                <div className="doc-fw-head"><b>{d.title}</b></div>
                <p>{d.detail}</p>
              </div>
            ))}
          </div>
        </section>
        <div className="doc-note" data-field="scopeNote">{doc.scopeNote}</div>
      </div>
    );
  }

  if (doc.kind === 'benchmark') {
    return (
      <div className="doc-body" data-testid="strategy-doc-body" data-doc-id={doc.id} data-doc-kind="benchmark">
        <div className="doc-hero">
          <div className="doc-title-row">
            <h3>{doc.title}</h3>
            <span className="doc-shorttag">{doc.shortTag}</span>
            <span className="tag dim">{doc.roleBadge}</span>
          </div>
          <div className="doc-oneliner">{doc.oneLiner}</div>
        </div>
        <section className="doc-section" data-field="benchmarkDetail">
          <h4>基准说明</h4>
          <p>{doc.detail}</p>
        </section>
      </div>
    );
  }

  return (
    <div className="doc-body" data-testid="strategy-doc-body" data-doc-id={doc.id} data-doc-kind="strategy">
      <div className="doc-hero">
        <div className="doc-title-row">
          <h3>{doc.title}</h3>
          <span className="tag gold">{doc.version}</span>
          <span className="doc-shorttag">{doc.shortTag}</span>
          <span className="tag dim">{doc.roleBadge}</span>
        </div>
        <div className="doc-oneliner">{doc.oneLiner}</div>
      </div>
      <div className="doc-grid">
        {STRATEGY_FIELDS.map((f) => (
          <section key={f.key} className={`doc-field doc-field-${f.key}`} data-field={f.key}>
            <h4>{f.label}</h4>
            <p>{doc[f.key]}</p>
          </section>
        ))}
      </div>
    </div>
  );
};

interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** 打开时定位的标签：PROJECT / 策略标签（如 DEMO_MA） */
  initialDocId?: string | null;
  /** 策略对比页传入的基准说明（仅打开时附加一个基准标签） */
  benchmarkDoc?: BenchmarkDoc | null;
}

export const StrategyDocModal: React.FC<ModalProps> = ({ open, onClose, initialDocId, benchmarkDoc = null }) => {
  const { mode } = useApp();
  const tabs = useMemo(() => {
    const base: { id: string; label: string }[] = DOC_TABS.map((t) => ({ id: t.id as string, label: t.label }));
    if (benchmarkDoc && !base.some((b) => b.id === benchmarkDoc.id)) base.push({ id: benchmarkDoc.id, label: '对比基准' });
    return base;
  }, [benchmarkDoc]);
  const [tab, setTab] = useState<string>('PROJECT');

  useEffect(() => {
    if (!open) return;
    const target = initialDocId && tabs.some((t) => t.id === initialDocId) ? initialDocId : (benchmarkDoc ? benchmarkDoc.id : 'PROJECT');
    setTab(target);
  }, [open, initialDocId, benchmarkDoc, tabs]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  const doc: DocEntry | null = tab === 'PROJECT'
    ? PROJECT_DOC
    : (benchmarkDoc && tab === benchmarkDoc.id ? benchmarkDoc : getDocById(tab));

  return (
    <div
      className="doc-overlay" data-testid="strategy-doc-modal"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="doc-card" role="dialog" aria-modal="true" aria-label="项目与策略说明书" data-testid="strategy-doc-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="doc-head">
          <div className="doc-head-title">项目与策略说明书 <span className="tiny">· 本地复盘与公开演示共用同一份方法论说明</span></div>
          <button className="ghost doc-close" onClick={onClose} data-testid="strategy-doc-close" title="关闭（ESC）" aria-label="关闭说明书">✕</button>
        </div>
        {mode === 'demo' && (
          <div className="doc-demo-banner" data-testid="doc-demo-banner">
            公开演示模式：本说明书阐述项目策略架构与研究方法论；当前页面展示的行情、成交与净值曲线均为程序生成的合成示例数据，非真实回测或实盘业绩。
          </div>
        )}
        <div className="doc-tabs" role="tablist" data-testid="strategy-doc-tabs">
          {tabs.map((t) => (
            <button
              key={t.id} role="tab" aria-selected={tab === t.id}
              className={cls('doc-tab', tab === t.id && 'on')}
              onClick={() => setTab(t.id)}
              data-testid={`strategy-doc-tab-${t.id}`}
            >{t.label}</button>
          ))}
        </div>
        <div className="doc-scroll thin" data-testid="strategy-doc-scroll">
          {doc ? <StrategyDocBody doc={doc} /> : <div className="muted-box">缺数据：未找到该策略的说明书。</div>}
        </div>
      </div>
    </div>
  );
};

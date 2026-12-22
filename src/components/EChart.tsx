// 轻量 ECharts React 封装：按需注册组件、自动 resize、事件绑定（不推送自定义内容到 window，不访问外网）
import React, { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { LineChart, BarChart, ScatterChart, CandlestickChart, HeatmapChart, CustomChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, MarkPointComponent, AxisPointerComponent, VisualMapComponent, LegendComponent, ToolboxComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([LineChart, BarChart, ScatterChart, CandlestickChart, HeatmapChart, CustomChart, GridComponent, TooltipComponent, DataZoomComponent, MarkLineComponent, MarkAreaComponent, MarkPointComponent, AxisPointerComponent, VisualMapComponent, LegendComponent, ToolboxComponent, CanvasRenderer]);
export { echarts };

interface Props {
  option: any; height?: number | string; style?: React.CSSProperties; notMerge?: boolean; lazyUpdate?: boolean;
  onReady?: (chart: echarts.ECharts) => void;
  events?: Record<string, (params: any) => void>;
  className?: string;
}
export const EChart: React.FC<Props> = ({ option, height = 300, style, notMerge = true, lazyUpdate = true, onReady, events, className }) => {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const eventsRef = useRef(events); eventsRef.current = events;
  useEffect(() => {
    if (!ref.current) return;
    const c = echarts.init(ref.current, undefined, { renderer: 'canvas' });
    chartRef.current = c;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(() => c.resize()); ro.observe(ref.current); }
    onReady?.(c);
    return () => { ro?.disconnect(); c.dispose(); chartRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    const h: Record<string, (p: any) => void> = {};
    for (const k of ['click', 'mouseover', 'mouseout', 'dblclick', 'datazoom', 'globalout', 'legendselectchanged', 'updateAxisPointer']) {
      h[k] = (p: any) => eventsRef.current?.[k]?.(p);
      c.off(k); c.on(k, h[k]);
    }
    return () => { for (const k of Object.keys(h)) c.off(k, h[k]); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { chartRef.current?.setOption(option, { notMerge, lazyUpdate }); }, [option, notMerge, lazyUpdate]);
  return <div className={className} ref={ref} style={{ height, width: '100%', ...style }} />;
};

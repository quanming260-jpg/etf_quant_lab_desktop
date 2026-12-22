// desktop 适配器：本机桌面直跑版（dist-desktop + ./scripts/start_desktop_demo.sh，端口 8712）。
// 数据来自桌面独立引擎生成的运行与本地缓存；仅本入口安装，共享页面不直接导入本模块。
import type { AppProvider } from './types';
import { createHttpProvider } from './httpProvider';

export function createDesktopProvider(): AppProvider {
  return createHttpProvider('desktop');
}

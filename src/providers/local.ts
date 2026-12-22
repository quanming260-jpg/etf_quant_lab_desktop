// local 适配器：本机只读研究快照（dist-local + ./scripts/start_local.sh，端口 8710）。
import type { AppProvider } from './types';
import { createHttpProvider } from './httpProvider';

export function createLocalProvider(): AppProvider {
  return createHttpProvider('local');
}

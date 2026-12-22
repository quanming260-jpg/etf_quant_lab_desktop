// 构建版本标识（EQL_EDITION=public|friends）；由 vite 构建期 define 注入 __EQL_EDITION__。
// 默认 friends（本机联调/好友版）；公开隔离版构建为 public，产物中物理不含仅好友版编入的扩展组件与预设。
declare const __EQL_EDITION__: string | undefined;

export type Edition = 'public' | 'friends';

export const EQL_EDITION: Edition =
  typeof __EQL_EDITION__ === 'string' && __EQL_EDITION__ === 'public' ? 'public' : 'friends';
export const IS_PUBLIC_EDITION = EQL_EDITION === 'public';
export const IS_FRIENDS_EDITION = EQL_EDITION === 'friends';

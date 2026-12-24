import { API_TYPES, LOCAL_MT_BASE_URL } from './config.js';

export const DEFAULT_LOCAL_MT_POLICY = Object.freeze({ mode: 'auto', idleMinutes: 90 });

export function isLocalMt(provider) {
  return provider?.apiType === API_TYPES.OPENAI && provider.baseUrl === LOCAL_MT_BASE_URL;
}

export function validLocalMtPolicy(policy) {
  return (
    policy &&
    typeof policy === 'object' &&
    Object.keys(policy).length === 2 &&
    ['auto', 'always'].includes(policy.mode) &&
    Number.isInteger(policy.idleMinutes) &&
    policy.idleMinutes >= 1 &&
    policy.idleMinutes <= 720
  );
}

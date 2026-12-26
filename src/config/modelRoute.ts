import { createHash } from 'node:crypto';
import type { StepCodeConfig } from './config.js';

// The provider is the resolved protocol. Never persist keys or endpoint URLs.
export function routeId(config: StepCodeConfig): string {
  const fields = [config.provider, (config.baseUrl ?? '').replace(/\/+$/, ''), config.model];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

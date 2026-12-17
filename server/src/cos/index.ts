import type { CosConfig } from '../config.js';
import type { CosAdapter } from '../types.js';
import { MockCosAdapter } from './mock.js';
import { TencentCosAdapter } from './real.js';

export function createCosAdapter(cosConfig: CosConfig): CosAdapter {
  if (cosConfig.mock) {
    return new MockCosAdapter({ latencyMs: cosConfig.mockLatencyMs });
  }
  return new TencentCosAdapter(cosConfig);
}

export { MockCosAdapter, TencentCosAdapter };

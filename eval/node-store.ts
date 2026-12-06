// File-backed KeyValueStore so evaluation runs are reproducible and do not re-hit public APIs.
import fs from 'node:fs';
import type { KeyValueStore } from '../src/core/net.ts';

export function fileStore(path: string): KeyValueStore & { flush(): void } {
  const data: Record<string, string> = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : {};
  let dirty = 0;
  const flush = () => {
    fs.writeFileSync(path, JSON.stringify(data));
    dirty = 0;
  };
  return {
    get: (k) => data[k],
    set(k, v) {
      data[k] = v;
      if (++dirty >= 20) flush();
    },
    flush,
  };
}

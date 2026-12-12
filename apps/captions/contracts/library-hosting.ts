export type ObjectCount = { files: number; bytes: number; unknown: number; missing: number };

export interface HostingInventory {
  owner: boolean;
  server: string;
  originals: ObjectCount;
  proxies: ObjectCount;
  temporary: { files: number; bytes: number; verified?: number };
  linked: number;
  cached: number;
  originalsStore: string;
  proxiesStore: string;
  jobs: { queued: number; running: number; stopped: number; failed: number; error?: string } | null;
}

export interface HostingPreview {
  token: string;
  files: number;
  originals: number;
  originalBytes: number;
  proxies: number;
  proxyBytes: number;
  finals: number;
  unavailable: number;
  exceptions: number;
  active: number;
  computers: { name: string; files: number }[];
}

export type ObjectCheck = { checked: number; errors: number; next: string | null };

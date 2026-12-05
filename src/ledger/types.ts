export type LedgerItem = {
  id: string;
  name: string;
  category: string;
  label?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
};

export type LedgerGroup = {
  name: string;
  items: LedgerItem[];
};

export type LedgerData = {
  groups: LedgerGroup[];
};

export type LedgerVersion = {
  id: string;
  ledgerId: string;
  versionNumber: number;
  label: string | null;
  revision: number;
  isPublished: boolean;
  data: LedgerData;
};

export type LedgerChangeKind = "edit" | "action";

export type LedgerChangeRow = {
  id: string;
  ledgerId: string;
  versionId: string | null;
  changeNumber: number;
  actorId: string;
  source: "voice" | "mcp" | "agent";
  kind: LedgerChangeKind;
  summary: string;
  command: Record<string, unknown>;
  revisionBefore: number | null;
  revisionAfter: number | null;
  beforeData: LedgerData | null;
  undoneAt: string | null;
  undoneByChangeId: string | null;
  createdAt: string;
};

export type AgentContext = {
  actorId: string;
  source: "voice" | "mcp" | "agent";
  idempotencyKey?: string;
};

export type LedgerTotal = {
  itemCount: number;
  subtotal: number;
};

export function computeLedgerTotal(data: LedgerData): LedgerTotal {
  let itemCount = 0;
  let subtotal = 0;
  for (const group of data.groups) {
    for (const item of group.items) {
      itemCount += 1;
      subtotal += item.quantity * item.unitPrice;
    }
  }
  return { itemCount, subtotal: Number(subtotal.toFixed(2)) };
}

export function cloneLedgerData(data: LedgerData): LedgerData {
  return structuredClone(data);
}

export function buildModelOpId(runId: string, turn: number): string {
  return `${runId}:t${turn}:model`;
}

export function buildToolOpId(
  runId: string,
  turn: number,
  actionIndex: number,
  callId: string,
): string {
  return `${runId}:t${turn}:tool:${actionIndex}:${callId}`;
}

export function buildApprovalOpId(
  runId: string,
  turn: number,
  actionIndex: number,
  callId: string,
): string {
  return `${runId}:t${turn}:approval:${actionIndex}:${callId}`;
}

export function buildSteerOpId(runId: string, turn: number, seq: number): string {
  return `${runId}:t${turn}:steer:${seq}`;
}

export function buildChildRunOpId(runId: string, turn: number, seq: number): string {
  return `${runId}:t${turn}:child:${seq}`;
}

export function buildRetrievalOpId(
  runId: string,
  messageId: string,
  queryHash: string,
): string {
  return `${runId}:retrieval:${messageId}:${queryHash}`;
}

export function buildOutputOpId(runId: string, turn: number, attempt: number): string {
  return `${runId}:t${turn}:output:${attempt}`;
}

export function buildManagedMemoryRetrievalOpId(
  runId: string,
  messageId: string,
  queryHash: string,
  turn?: number,
): string {
  return `${runId}:managed-memory:${messageId}${turn !== undefined ? `:t${turn}` : ""}:${queryHash}`;
}

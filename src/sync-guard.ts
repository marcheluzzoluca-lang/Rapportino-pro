// Guard against stale-instance overwrite of the cloud snapshot.
//
// Problem: on Cloud Run several instances can run at once, each with its
// own local SQLite file. Every instance uploads the WHOLE database as a
// Firestore snapshot, last writer wins, with no version check. A stale
// instance (started before another instance saved new reports) therefore
// overwrites the cloud snapshot with its older copy, and the next
// restart/restore makes the newer reports disappear.
//
// Rule: an instance may upload only if the remote manifest is exactly
// the snapshot it last downloaded or uploaded (its known base), or if
// no remote snapshot exists yet. If the remote snapshot has moved on
// since this instance last synced, this instance is stale: refuse the
// upload and surface the conflict instead of destroying newer data.

export interface UploadDecision {
  allow: boolean;
  reason: string;
}

export function decideUpload(
  remoteUpdatedAt: string | null | undefined,
  lastSyncedUpdatedAt: string | null | undefined,
): UploadDecision {
  if (!remoteUpdatedAt) {
    return { allow: true, reason: 'nessuno snapshot remoto esistente' };
  }
  if (lastSyncedUpdatedAt && remoteUpdatedAt === lastSyncedUpdatedAt) {
    return { allow: true, reason: 'snapshot remoto uguale alla base nota di questa istanza' };
  }
  return {
    allow: false,
    reason:
      `snapshot remoto (${remoteUpdatedAt}) più recente della base di questa istanza ` +
      `(${lastSyncedUpdatedAt || 'mai sincronizzata'}): istanza non aggiornata, ` +
      'upload rifiutato per non cancellare dati più recenti',
  };
}

// Chunk documents are namespaced by snapshot generation so two
// concurrent uploads can never interleave chunks of different
// snapshots under one manifest.
export function chunkDocId(generation: string, index: number): string {
  return `database_state_chunk_${generation}_${index}`;
}

export function newGeneration(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

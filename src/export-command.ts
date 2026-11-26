export function exportCommand(entityIds: string[], format: Record<string, unknown>) {
  return {
    type: 'modeling_cmd_req',
    cmd_id: crypto.randomUUID(),
    cmd: { type: 'export3d', compression: 'zstd', entity_ids: entityIds, format },
  }
}

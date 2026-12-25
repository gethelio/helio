import type { AuditRecord } from '../types'

function formatBytes(bytes: number): string {
  const kib = bytes / 1_024
  return kib < 1_024 ? `${kib.toFixed(1)} KiB` : `${(kib / 1_024).toFixed(1)} MiB`
}

/** The one line that says why a record shows less than the call carried, or null. */
function noteFor(record: AuditRecord): string | null {
  if (record.body_omitted_bytes !== undefined) {
    return `Arguments, evidence and response are too large to show here (${formatBytes(record.body_omitted_bytes)}). Export the audit log to read them.`
  }
  const marker = record.evidence_chain?.['tool_input_truncated']
  if (marker === null || typeof marker !== 'object') return null
  const { bytes, omitted_fields: omitted } = marker as Record<string, unknown>
  if (typeof bytes !== 'number' || typeof omitted !== 'number') return null
  return `Stored without ${String(omitted)} large ${omitted === 1 ? 'field' : 'fields'}. The call carried ${formatBytes(bytes)} of arguments.`
}

/** Shown under a record's input when its arguments were stored truncated or its body was left out. */
export function StoredBodyNote({ record }: { record: AuditRecord }) {
  const note = noteFor(record)
  return note === null ? null : <p className="mt-1 text-[11px] text-amber-700">{note}</p>
}

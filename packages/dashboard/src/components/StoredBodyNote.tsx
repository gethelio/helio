import type { AuditRecord } from '../types'

function formatBytes(bytes: number): string {
  const kib = bytes / 1_024
  return kib < 1_024 ? `${kib.toFixed(1)} KiB` : `${(kib / 1_024).toFixed(1)} MiB`
}

function markerOf(record: AuditRecord, name: string): Record<string, unknown> | null {
  const marker = record.evidence_chain?.[name]
  return marker !== null && typeof marker === 'object' ? (marker as Record<string, unknown>) : null
}

/** One line for each reason a record shows less than the call carried. */
function notesFor(record: AuditRecord): readonly string[] {
  if (record.body_omitted_bytes !== undefined) {
    return [
      `Arguments, evidence and response are too large to show here (${formatBytes(record.body_omitted_bytes)}). Export the audit log to read them.`,
    ]
  }
  const notes: string[] = []
  const input = markerOf(record, 'tool_input_truncated')
  if (typeof input?.['bytes'] === 'number' && typeof input['omitted_fields'] === 'number') {
    const omitted = input['omitted_fields']
    notes.push(
      `Stored without ${String(omitted)} large ${omitted === 1 ? 'field' : 'fields'}. The call carried ${formatBytes(input['bytes'])} of arguments.`,
    )
  }
  const response = markerOf(record, 'upstream_response_truncated')
  if (typeof response?.['bytes'] === 'number') {
    notes.push(
      `The response was ${formatBytes(response['bytes'])}. Only its envelope and small fields are stored.`,
    )
  } else if (response?.['unserializable'] === true) {
    notes.push('The response could not be written as JSON, so none of it is stored.')
  }
  return notes
}

/** Shown under a record's input when its arguments or response were stored truncated or its body was left out. */
export function StoredBodyNote({ record }: { record: AuditRecord }) {
  return notesFor(record).map((note) => (
    <p key={note} className="mt-1 text-[11px] text-amber-700">
      {note}
    </p>
  ))
}

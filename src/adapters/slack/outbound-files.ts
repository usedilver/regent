import type { Conversation } from '../../core/types.ts'
import {
  FileShareUnconfirmed,
  type OutboundFile,
  type SharedFile,
} from '../../core/outbound-files.ts'
import { type SlackApi, slackErrorCode } from './api.ts'
import { FILE_ID } from './files.ts'

const UPLOAD_TIMEOUT_MS = 120_000

export async function uploadSlackFiles(
  api: SlackApi,
  destination: Conversation,
  files: OutboundFile[],
  signal: AbortSignal,
  upload: typeof fetch = fetch,
): Promise<SharedFile[]> {
  const tickets: SharedFile[] = []
  for (const { name, bytes } of files) {
    signal.throwIfAborted()
    const ticket = await api('files.getUploadURLExternal', {
      filename: name,
      length: bytes.length,
    }).catch((error: unknown) => {
      if (slackErrorCode(error) === 'missing_scope') {
        throw new Error('El bot de Slack necesita el permiso files:write.')
      }
      throw new Error('Slack no pudo iniciar la subida del archivo.')
    })
    if (typeof ticket.file_id !== 'string' || !FILE_ID.test(ticket.file_id)) {
      throw new Error('Slack no devolvió un identificador de archivo válido.')
    }
    const url = new URL(ticket.upload_url)
    if (url.origin !== 'https://files.slack.com' || url.username || url.password) {
      throw new Error('Slack devolvió un destino de subida no válido.')
    }
    const response = await upload(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes as Buffer<ArrayBuffer>,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
    }).catch(() => {
      signal.throwIfAborted()
      throw new Error('Falló la transferencia del archivo a Slack.')
    })
    if (!response.ok) throw new Error(`Slack rechazó la transferencia (HTTP ${response.status}).`)
    tickets.push({ name, id: ticket.file_id })
  }

  signal.throwIfAborted()
  try {
    const result = await api('files.completeUploadExternal', {
      channel_id: destination.channel,
      ...(destination.thread ? { thread_ts: destination.thread } : {}),
      files: tickets.map(({ id, name }) => ({ id, title: name })),
    })
    if (tickets.every(({ id }) => result.files?.some((file: { id: string }) => file.id === id))) {
      return tickets
    }
  } catch {
    // The request may have reached Slack even if its HTTP response was lost.
  }

  const verified = await Promise.all(
    tickets.map(async ({ id }) => {
      const result = await api('files.info', { file: id }).catch(() => undefined)
      const shares = result?.file?.shares
      return [
        ...(shares?.private?.[destination.channel] ?? []),
        ...(shares?.public?.[destination.channel] ?? []),
      ].some((share: { thread_ts?: string }) => (share.thread_ts ?? null) === destination.thread)
    }),
  )
  if (verified.every(Boolean)) return tickets
  throw new FileShareUnconfirmed(
    'No se pudo confirmar la publicación de todos los adjuntos. Revisa el hilo antes de reintentar.',
  )
}

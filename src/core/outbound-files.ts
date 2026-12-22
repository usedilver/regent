import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const OUTBOUND_FILE_COUNT = 10
const MAX_BATCH_BYTES = 50 * 1024 * 1024

export const OUTBOUND_FILE_NAME = /^[^./\\\x00-\x1f\x7f][^/\\\x00-\x1f\x7f]{0,199}$/u

export interface OutboundFile {
  name: string
  bytes: Buffer
}

export interface SharedFile {
  name: string
  id: string
}

export class FileShareUnconfirmed extends Error {}

export class OutboundFiles {
  private directory?: Promise<string>
  private sending = false
  private unconfirmed?: FileShareUnconfirmed
  private readonly shared = new Map<string, SharedFile>()

  prepare(): Promise<string> {
    return (this.directory ??= realpath(tmpdir()).then((root) =>
      mkdtemp(path.join(root, 'regent-outbound-')),
    ))
  }

  async send(
    names: string[],
    upload: (files: OutboundFile[]) => Promise<SharedFile[]>,
    signal: AbortSignal,
  ): Promise<SharedFile[]> {
    if (!this.directory) throw new Error('Prepare the delivery directory before sharing files.')
    if (this.sending) throw new Error('Wait for the current file upload to finish.')
    if (this.unconfirmed) throw this.unconfirmed
    this.sending = true

    try {
      const directory = await this.directory
      if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory()) {
        throw new Error('The delivery directory is unavailable.')
      }

      const pending: OutboundFile[] = []
      let remaining = MAX_BATCH_BYTES
      for (const name of new Set(names)) {
        signal.throwIfAborted()
        if (this.shared.has(name)) continue
        if (!OUTBOUND_FILE_NAME.test(name)) throw new Error('Pass only staged file names.')
        const bytes = await readStagedFile(path.join(directory, name), remaining, signal)
        pending.push({ name, bytes })
        remaining -= bytes.length
      }

      signal.throwIfAborted()
      if (pending.length) {
        for (const file of await upload(pending)) this.shared.set(file.name, file)
      }
      return [...new Set(names)].map((name) => {
        const file = this.shared.get(name)
        if (!file) throw new Error('Slack did not confirm all attachments.')
        return file
      })
    } catch (error) {
      if (error instanceof FileShareUnconfirmed) this.unconfirmed = error
      throw error
    } finally {
      this.sending = false
    }
  }

  async close(): Promise<void> {
    if (this.directory) {
      const directory = await this.directory.catch(() => undefined)
      if (directory) await rm(directory, { recursive: true, force: true })
    }
  }
}

async function readStagedFile(
  file: string,
  remaining: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1) throw new Error('Stage a regular file, without links.')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

  try {
    const opened = await handle.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1) {
      throw new Error('The staged file changed while opening it.')
    }
    if (!opened.size) throw new Error('Slack cannot upload an empty file.')
    if (opened.size > remaining) throw new Error('Attachments must total at most 50 MiB.')
    const bytes = Buffer.allocUnsafe(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('The staged file changed while reading it.')
      offset += bytesRead
    }
    if ((await handle.stat()).size !== bytes.length) {
      throw new Error('The staged file changed while reading it.')
    }
    return bytes
  } finally {
    await handle.close()
  }
}

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { uploadSlackFiles } from '../src/adapters/slack/outbound-files.ts'
import { FileShareUnconfirmed, OutboundFiles } from '../src/core/outbound-files.ts'
import { ToolSchemas } from '../src/core/tool-schemas.ts'

const destination = { channel: 'DREQUEST', thread: '123.456' }
const signal = new AbortController().signal

test('stages bytes, shares one batch in the current thread and reuses confirmed attachments', async (t) => {
  const outbound = new OutboundFiles()
  t.after(() => outbound.close())
  const directory = await outbound.prepare()
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700)
  await fs.writeFile(path.join(directory, 'hola.txt'), 'hola')
  await fs.writeFile(path.join(directory, 'hola.zip'), 'zip fixture')

  const uploads = []
  let tickets = 0
  const api = async (method, args) => {
    if (method === 'files.getUploadURLExternal') {
      tickets++
      assert.equal(args.length, args.filename === 'hola.txt' ? 4 : 11)
      return { file_id: `FTEST${tickets}`, upload_url: `https://files.slack.com/upload/${tickets}` }
    }
    assert.equal(method, 'files.completeUploadExternal')
    assert.deepEqual(args, {
      channel_id: 'DREQUEST',
      thread_ts: '123.456',
      files: [
        { id: 'FTEST1', title: 'hola.txt' },
        { id: 'FTEST2', title: 'hola.zip' },
      ],
    })
    return { files: args.files }
  }
  const upload = async (url, init) => {
    assert.equal(url.origin, 'https://files.slack.com')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).has('authorization'), false)
    uploads.push(Buffer.from(init.body).toString())
    return new Response()
  }
  const send = (files) =>
    outbound.send(
      files,
      (batch) => uploadSlackFiles(api, destination, batch, signal, upload),
      signal,
    )

  const result = await send(['hola.txt', 'hola.zip'])
  assert.deepEqual(result, [
    { id: 'FTEST1', name: 'hola.txt' },
    { id: 'FTEST2', name: 'hola.zip' },
  ])
  assert.deepEqual(await send(['hola.txt', 'hola.zip']), result)
  assert.deepEqual(uploads, ['hola', 'zip fixture'])
  assert.equal(tickets, 2)

  await outbound.close()
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' })
})

test('rejects traversal, symlinks, hard links and oversized batches before making a Slack call', async (t) => {
  const outbound = new OutboundFiles()
  t.after(() => outbound.close())
  const directory = await outbound.prepare()
  const file = path.join(directory, 'test.txt')
  await fs.writeFile(file, 'hola')
  await fs.symlink(file, path.join(directory, 'symlink.txt'))
  await fs.link(file, path.join(directory, 'hardlink.txt'))
  const large = path.join(directory, 'large.txt')
  await fs.writeFile(large, '')
  await fs.truncate(large, 50 * 1024 * 1024 + 1)

  for (const name of ['../test.txt', '/tmp/test.txt', 'folder/test.txt', 'folder\\test.txt']) {
    assert.equal(ToolSchemas.regent_share_files.safeParse({ files: [name] }).success, false)
  }

  const upload = () => assert.fail('must validate all files before uploading')
  await assert.rejects(outbound.send(['symlink.txt'], upload, signal), /without links/)
  await assert.rejects(outbound.send(['hardlink.txt'], upload, signal), /without links/)
  await assert.rejects(outbound.send(['large.txt'], upload, signal), /50 MiB/)
})

test('a lost completion response checks the actual share before accepting or retrying', async (t) => {
  const outbound = new OutboundFiles()
  t.after(() => outbound.close())
  const directory = await outbound.prepare()
  await fs.writeFile(path.join(directory, 'hola.txt'), 'hola')
  const file = { name: 'hola.txt', bytes: Buffer.from('hola') }
  let thread = 'another-thread'
  let requests = 0
  const api = async (method) => {
    requests++
    if (method === 'files.getUploadURLExternal') {
      return { file_id: 'FTEST1', upload_url: 'https://files.slack.com/upload/1' }
    }
    if (method === 'files.completeUploadExternal') throw new Error('lost response')
    return { file: { shares: { private: { DREQUEST: [{ thread_ts: thread }] } } } }
  }
  const upload = async () => new Response()
  const send = () =>
    outbound.send(
      ['hola.txt'],
      (batch) => uploadSlackFiles(api, destination, batch, signal, upload),
      signal,
    )
  await assert.rejects(send(), FileShareUnconfirmed)
  await assert.rejects(send(), FileShareUnconfirmed)
  assert.equal(requests, 3, 'a repeat must not request a second upload ticket')

  thread = destination.thread
  assert.deepEqual(await uploadSlackFiles(api, destination, [file], signal, upload), [
    { name: 'hola.txt', id: 'FTEST1' },
  ])
})

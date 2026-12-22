import { GitReadOperations } from './query-git.ts'
import { z } from 'zod'
import { OUTBOUND_FILE_COUNT, OUTBOUND_FILE_NAME } from './outbound-files.ts'
import { RoomRequest } from './rooms.ts'
import { StatusRequest } from './progress.ts'

export const ToolSchemas = {
  regent_reply: z.object({ text: z.string().trim().max(500000) }),
  regent_git_publish: z.object({
    directory: z.string().min(1).max(1000).default('.'),
    action: z.enum(['push', 'delete_branch']),
    branch: z.string().min(1).max(250),
  }),
  regent_read_history: z.object({
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    max_chars: z.number().int().min(1).max(16000).default(12000),
  }),
  regent_get_attachment: z.object({
    file_id: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  }),
  regent_share_files: z.object({
    files: z.array(z.string().regex(OUTBOUND_FILE_NAME)).min(1).max(OUTBOUND_FILE_COUNT).optional(),
  }),
  regent_git_read: z.object({
    operation: z.enum(GitReadOperations),
    args: z.array(z.string().max(2000)).max(80).default([]),
    directory: z.string().min(1).default('.'),
  }),
  regent_cleanup_worktree: z.object({
    pull_requests: z
      .array(
        z.object({
          directory: z.string().min(1).max(1000).default('.'),
          number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        }),
      )
      .max(20)
      .default([]),
  }),
  regent_create_room: RoomRequest,
  regent_use_repo: z.object({
    repo: z.string().min(1),
    handoff: z.string().min(1).max(20000),
    intent: z.enum(['ask', 'patch', 'task', 'project']).optional(),
  }),
  regent_status: StatusRequest,
  regent_ask_human: z.object({
    question: z.string().min(1).max(3000),
    options: z.array(z.string().max(200)).max(5).optional(),
  }),
  regent_cancel: z.object({ reason: z.string().min(1).max(2000) }),
  regent_propose_thread: z.object({
    repo: z.string().min(1).max(500),
    summary: z.string().min(1).max(4000),
  }),
}

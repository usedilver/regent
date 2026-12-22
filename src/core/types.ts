import type { ActivityEvent } from './activities.ts'
import type { HistorySource } from './history.ts'
import type { Intent } from './intent.ts'
import type { OutboundFile, SharedFile } from './outbound-files.ts'

export type ConversationState = 'idle' | 'queued' | 'running' | 'waiting_human' | 'interrupted'

export type RunState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'waiting_human'

export interface Inbound {
  adapter: 'slack' | 'cli' | 'mcp'
  eventId: string
  key: string
  author: string
  text: string
  channel: string
  thread?: string
  replyThread?: string
  team?: string
  transcript?: string
  history?: HistorySource
  intent?: Intent
  repo?: string
}

export interface Conversation {
  key: string
  adapter: Inbound['adapter']
  channel: string
  thread: string | null
  team: string | null
  author: string
  cwd: string
  state: ConversationState
  session_id: string | null
  session_cwd?: string | null
  updated_at: number
  task_id: string | null
}

export interface Run {
  id: string
  conversation_key: string
  author: string
  prompt: string
  transcript: string | null
  reply_thread: string | null
  reply_channel: string | null
  intent: Intent
  state: RunState
  created_at: number
  result: string | null
  error: string | null
  cost: number
}

export interface FinishOptions {
  userStopped?: boolean
  /** The work continues in a queued run; adapters close activity without posting a reply. */
  continued?: boolean
}

export interface Output {
  shareFiles?(
    destination: Conversation,
    files: OutboundFile[],
    signal: AbortSignal,
  ): Promise<SharedFile[]>
  activity?(conversation: Conversation, run: Run, event: ActivityEvent): void
  /** Whether the adapter has an active native working indicator. */
  animates?(conversation: Conversation): boolean
  question?(
    conversation: Conversation,
    question: { id: string; text: string; options: string[] },
  ): Promise<void>
  notice(conversation: Conversation, text: string): Promise<void>
  status(conversation: Conversation, status: 'processing' | 'active' | 'suspended'): Promise<void>
  /** Non-notifying progress for the activity timeline, never a conversational notice. */
  progress?(conversation: Conversation, run: Run, text: string): Promise<void>
  recoverProgress?(): Promise<void>
  delta(conversation: Conversation, run: Run, text: string): Promise<void>
  finish(conversation: Conversation, run: Run, text: string, options?: FinishOptions): Promise<void>
  /** The conversation re-anchored: subsequent activity follows its new destination. */
  moved?(run: Run): Promise<void>
  flush?(): Promise<void>
}

/** What the requester sees when the agent proposes continuing in another project's thread. */
export interface ThreadProposalMessage {
  id: string
  project: string
  current: string
  summary: string
}

/** Slack threads Regent opens for another project, only after the requester confirms. */
export interface Threads {
  propose(conversation: Conversation, proposal: ThreadProposalMessage): Promise<string>
  open(channel: string, text: string): Promise<string>
  permalink(channel: string, ts: string): Promise<string | undefined>
  settle(channel: string, ts: string, text: string): Promise<void>
  whisper(channel: string, thread: string | null, user: string, text: string): Promise<void>
}

export interface Rooms {
  create(name: string): Promise<string>
  find(name: string): Promise<string | undefined>
  invite(channel: string, user: string): Promise<void>
  validateUser(user: string): Promise<void>
}

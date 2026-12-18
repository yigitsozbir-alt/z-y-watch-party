import type { Slot } from "../config";
import type { DebugMessage } from "../debug/measure";
import type { PlaybackState } from "../sync/engine";

export type ConnectionStatus = "connecting" | "online" | "reconnecting" | "offline";

export interface Member {
  userId: string;
  slot: Slot;
  name: string;
}

export interface ChatMessage {
  id: string;
  slot: Slot;
  body: string;
  /** ISO timestamp (server time once persisted) */
  createdAt: string;
  status?: "sending" | "sent" | "failed";
}

export interface Reaction {
  id: string;
  emoji: string;
  slot: Slot;
}

export interface PresenceEntry {
  slot: Slot;
  device: string;
}

export interface MemberInfo {
  slot: Slot;
  name: string;
  lastSeenAt: string | null;
}

export interface TransportHandlers {
  onStatus(status: ConnectionStatus): void;
  /** (re)joined the channel: resync state and history */
  onJoined(): void;
  onState(payload: unknown): void;
  onChat(payload: unknown): void;
  onReaction(payload: unknown): void;
  onHello(payload: unknown): void;
  onPresence(entries: PresenceEntry[]): void;
  /** ?debug=1 measurement traffic ("dbg" broadcasts); ignored unless the panel is open */
  onDebug(payload: unknown): void;
}

export interface RoomTransport {
  connect(handlers: TransportHandlers): void;
  /** Re-open the channel now if it is not joined (tab visible again, network back). */
  ensureConnected(): void;
  disconnect(): Promise<void>;

  sendState(s: PlaybackState): void;
  sendChat(m: ChatMessage): void;
  sendReaction(r: Reaction): void;
  sendHello(): void;
  sendDebug(m: DebugMessage): void;

  loadState(): Promise<PlaybackState | null>;
  saveState(s: PlaybackState): Promise<void>;
  loadMessages(limit: number): Promise<ChatMessage[]>;
  saveMessage(id: string, body: string): Promise<ChatMessage>;
  loadMembers(): Promise<MemberInfo[]>;
  serverNow(): Promise<number>;
  touch(): Promise<void>;
}

export type SignInResult = { ok: true; member: Member } | { ok: false; error: string };

export interface AuthApi {
  /** Current session's membership; null when signed out. Throws on network errors. */
  currentMember(): Promise<Member | "not-member" | null>;
  signIn(slot: Slot, code: string): Promise<SignInResult>;
  signOut(): Promise<void>;
  onSignedOut(cb: () => void): () => void;
}

export interface Backend {
  auth: AuthApi;
  createTransport(member: Member, device: string): RoomTransport;
}

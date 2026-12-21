import { EventEmitter } from "node:events";
import type { StreamEvent } from "../shared/types.js";

const chatEmitters = new Map<string, EventEmitter>();
const everyChat = new Set<(chatId: string, event: StreamEvent) => void>();

function emitterFor(chatId: string): EventEmitter {
  let em = chatEmitters.get(chatId);
  if (!em) {
    em = new EventEmitter();
    em.setMaxListeners(30);
    chatEmitters.set(chatId, em);
  }
  return em;
}

export function emitChatEvent(chatId: string, event: StreamEvent): void {
  emitterFor(chatId).emit("event", event);
  for (const listener of everyChat) listener(chatId, event);
}

/** Every session's events, for watchers of the whole bridge (the swarm monitor). */
export function onAnyChatEvent(listener: (chatId: string, event: StreamEvent) => void): () => void {
  everyChat.add(listener);
  return () => {
    everyChat.delete(listener);
  };
}

export function onChatEvent(chatId: string, listener: (event: StreamEvent) => void): () => void {
  const em = emitterFor(chatId);
  em.on("event", listener);
  return () => {
    em.off("event", listener);
  };
}

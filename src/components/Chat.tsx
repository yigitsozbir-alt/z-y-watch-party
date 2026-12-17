"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { MEMBERS, type Slot } from "@/lib/config";
import type { ChatMessage } from "@/lib/room/types";
import { RetryIcon, SendIcon } from "./icons";

const timeFmt = new Intl.DateTimeFormat("tr-TR", { hour: "2-digit", minute: "2-digit" });

function timeOf(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : timeFmt.format(d);
}

export default function Chat({
  messages,
  me,
  partner,
  onSend,
}: {
  messages: ChatMessage[];
  me: Slot;
  partner: Slot;
  onSend: (body: string, retryId?: string) => void;
}) {
  const [text, setText] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastId = messages.at(-1)?.id;
  const lastMine = messages.at(-1)?.slot === me;

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom || lastMine) el.scrollTop = el.scrollHeight;
  }, [lastId, lastMine]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const body = text.trim();
    if (!body) return;
    onSend(body);
    setText("");
    inputRef.current?.focus();
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={listRef}
        role="log"
        aria-label="Sohbet"
        aria-live="polite"
        tabIndex={0}
        className="zy-scroll-y relative min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3 outline-none lg:px-5"
        data-testid="chat-log"
      >
        {messages.length === 0 && (
          <p className="pt-6 text-center font-display text-lg italic text-dusk">
            {MEMBERS[partner].dative} ilk mesajı sen yaz.
          </p>
        )}
        {messages.map((m) => {
          const mine = m.slot === me;
          return (
            <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`} data-testid="chat-message" data-mine={mine}>
              <div className={`max-w-[82%] ${mine ? "items-end" : "items-start"} flex flex-col`}>
                <div
                  className={`whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-[0.95rem] leading-snug ${
                    mine
                      ? "rounded-br-md bg-wine-700/80 text-ivory"
                      : "rounded-bl-md bg-night-700/90 text-ivory ring-1 ring-white/[0.05]"
                  } ${m.status === "sending" ? "opacity-70" : ""}`}
                >
                  {m.body}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 px-1 text-[0.7rem] text-dusk">
                  {!mine && <span>{MEMBERS[m.slot].name}</span>}
                  <span>{timeOf(m.createdAt)}</span>
                  {m.status === "failed" && (
                    <button
                      type="button"
                      onClick={() => onSend(m.body, m.id)}
                      className="inline-flex items-center gap-1 text-wine-300 underline-offset-2 hover:underline"
                    >
                      <RetryIcon className="h-3 w-3" /> Gönderilemedi, tekrar dene
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <form onSubmit={submit} className="zy-safe-bottom flex items-center gap-2 border-t border-white/[0.06] bg-night-950/60 px-3 pt-2 backdrop-blur lg:px-5">
        <label htmlFor="zy-chat" className="sr-only">
          Mesaj
        </label>
        <input
          ref={inputRef}
          id="zy-chat"
          type="text"
          autoComplete="off"
          enterKeyHint="send"
          maxLength={1000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={`${MEMBERS[partner].dative} yaz…`}
          className="min-w-0 flex-1 rounded-full border border-white/10 bg-night-900/80 px-4 py-2.5 text-base text-ivory outline-none placeholder:text-dusk focus:border-wine-400/60"
        />
        <button
          type="submit"
          aria-label="Gönder"
          disabled={!text.trim()}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-wine-600 text-ivory transition hover:bg-wine-500 disabled:opacity-40"
        >
          <SendIcon className="h-5 w-5" />
        </button>
      </form>
    </div>
  );
}

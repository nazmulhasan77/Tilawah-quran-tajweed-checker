/**
 * Nabr (api.qurani.ai) streaming protocol, `/v2`.
 * Every WebSocket message is MessagePack-encoded binary.
 */

/** Methods the client sends to the server. */
export const WS_METHODS = {
  START_TILAWA_SESSION: "START_TILAWA_SESSION",
  CHECK_TILAWA_AUDIO: "CHECK_TILAWA_AUDIO",
  RESET_TILAWA_SESSION: "RESET_TILAWA_SESSION",
  KEEP_ALIVE: "KEEP_ALIVE",
} as const;

/** Events the server sends to the client. */
export const WS_EVENTS = {
  QRC_CLIENT_CONNECTED: "QRC_CLIENT_CONNECTED",
  TILAWA_SESSION_STARTED: "TILAWA_SESSION_STARTED",
  TILAWA_SESSION_ENDED: "TILAWA_SESSION_ENDED",
  TILAWA_RESULT: "TILAWA_RESULT",
  KEEP_ALIVE: "KEEP_ALIVE",
  QRC_ERROR: "QRC_ERROR",
} as const;

export type AudioFormat = "wav" | "opus";
export type NabrLanguage = "ar" | "en" | "es" | "tr" | "id" | "ur";

// ---------------------------------------------------------------------------
// Payloads sent by the client
// ---------------------------------------------------------------------------

export type StartTilawaSessionPayload = {
  method: "START_TILAWA_SESSION";
  /** null or left out: search mode (server finds the place from the audio). */
  chapter_index?: number | null;
  /** Required together with chapter_index. */
  verse_index?: number | null;
  /** Required together with chapter_index. */
  word_index?: number | null;
  /** Search mode only: Madani Mushaf page hint, 1-604. */
  page_index?: number | null;
  /** 1-3 */
  hafz_level: number;
  /** 1-5. 1: memorization + tajweed and phonetic. 2-5: memorization only. */
  tajweed_level: number;
};

export type CheckTilawaAudioPayload = {
  method: "CHECK_TILAWA_AUDIO";
  /**
   * Opus: one 20 ms raw packet (320 samples at 16 kHz, mono).
   * WAV: one complete 16 kHz mono 16-bit WAV file.
   */
  audio: Uint8Array;
  client_sent_at_ms?: number;
};

export type ResetTilawaSessionPayload = {
  method: "RESET_TILAWA_SESSION";
};

export type KeepAlivePayload = {
  method: "KEEP_ALIVE";
  sent_at: number;
};

export type ClientPayload =
  | StartTilawaSessionPayload
  | CheckTilawaAudioPayload
  | ResetTilawaSessionPayload
  | KeepAlivePayload;

// ---------------------------------------------------------------------------
// Events received from the server
// ---------------------------------------------------------------------------

export type QRCWord = {
  chapter: number;
  verse: number;
  word: number;
};

export type Mistake = {
  chapter: number;
  verse: number;
  word: number;
  /** Zero-based index in the word's phonemes, not its Arabic characters. */
  letter: number;
  /** The word with tashkeel. */
  speech_like: string;
  /** Localized tip; some include the reason. */
  message: string;
  /** Stable id, e.g. "tadeef_extra". */
  error_code?: string | null;
};

export type SubstitutedWord = {
  /** The expected word. */
  chapter: number;
  verse: number;
  word: number;
  /** The Quran word read instead; null if not a Quran word. */
  said: QRCWord | null;
  /** What was heard, in Arabic letters. */
  speech_like: string;
  message: string;
};

export type QrcClientConnectedEvent = {
  event: "QRC_CLIENT_CONNECTED";
  websocket_id: string;
  credits_balance?: number | null;
};

export type TilawaSessionStartedEvent = {
  event: "TILAWA_SESSION_STARTED";
  /** 6 = success. */
  exit_code: number;
  session_id: string;
};

export type TilawaSessionEndedEvent = {
  event: "TILAWA_SESSION_ENDED";
  session_id: string;
  asr_call_count: number;
};

export type TilawaResultEvent = {
  event: "TILAWA_RESULT";
  /** 6 = nothing new confirmed, 7 = no match / ASR timeout, 8 = end of surah. */
  exit_code: number;
  chapter_index: number;
  verse_index: number;
  word_index: number;
  /** Search mode: true until the place is found. */
  searching: boolean;
  /** Full list heard after the confirmed position; replace the previous one. */
  pending_words?: QRCWord[];
  /** Words confirmed on this result. */
  confirmed_words?: QRCWord[];
  /** Memorization errors. */
  skipped_words?: QRCWord[];
  substituted_words?: SubstitutedWord[];
  tajweed_mistakes?: Mistake[];
  letter_mistakes?: Mistake[];
};

export type KeepAliveEvent = {
  event: "KEEP_ALIVE";
  timestamp: number;
  websocket_id: string;
};

export type QrcErrorEvent = {
  event: "QRC_ERROR";
  code: string;
  message: string;
  websocket_id?: string;
};

export type ServerEvent =
  | QrcClientConnectedEvent
  | TilawaSessionStartedEvent
  | TilawaSessionEndedEvent
  | TilawaResultEvent
  | KeepAliveEvent
  | QrcErrorEvent;

// ---------------------------------------------------------------------------
// Exit codes
// ---------------------------------------------------------------------------

/** Sent on TILAWA_SESSION_STARTED. 6 means the session is running. */
export const SESSION_START_ERROR_LABELS: Record<number, string> = {
  9: "page_index ১–৬০৪ সীমার বাইরে",
  0: "chapter_index শূন্য",
  1: "chapter_index দেওয়া হয়েছে, কিন্তু verse_index নেই",
  2: "chapter_index দেওয়া হয়েছে, কিন্তু word_index নেই",
};

/** Sent on TILAWA_RESULT. */
export const RESULT_EXIT_CODE_LABELS: Record<number, string> = {
  6: "নতুন কোনো শব্দ নিশ্চিত হয়নি",
  7: "এই অবস্থানের কাছাকাছি অডিও মেলেনি (অথবা ASR সময় শেষ)",
  8: "সূরা শেষ",
};

export const SUCCESS_EXIT_CODE = 6;

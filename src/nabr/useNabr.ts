import { useCallback, useEffect, useRef, useState } from "react";
import { decode, encode } from "@msgpack/msgpack";
import {
  RESULT_EXIT_CODE_LABELS,
  SESSION_START_ERROR_LABELS,
  SUCCESS_EXIT_CODE,
  WS_EVENTS,
  WS_METHODS,
} from "./types";
import type {
  AudioFormat,
  CheckTilawaAudioPayload,
  Mistake,
  NabrLanguage,
  QRCWord,
  ResetTilawaSessionPayload,
  ServerEvent,
  StartTilawaSessionPayload,
  SubstitutedWord,
} from "./types";
import { SAMPLE_RATE, WAV_CHUNK_SAMPLES, floatToPcm16, pcmToWav } from "./wav";

const DEFAULT_BASE_URL = "wss://api.qurani.ai/v2";
const SURAH_ENDED_EXIT_CODE = 8;

export type ConnectionStatus = "idle" | "connecting" | "connected" | "closed";

export type SessionInfo = {
  websocketId: string | null;
  creditsBalance: number | null;
  sessionId: string | null;
  startExitCode: number | null;
  asrCallCount: number | null;
};

export type RecitationFeedback = {
  searching: boolean;
  /** Current position: last confirmed word, or the next expected word. */
  chapter: number;
  verse: number;
  word: number;
  exitCode: number | null;
  surahEnded: boolean;
  confirmed: QRCWord[];
  /** Heard but not confirmed yet — replace on every result. */
  pending: QRCWord[];
  skipped: QRCWord[];
  substituted: SubstitutedWord[];
  tajweedMistakes: Mistake[];
  letterMistakes: Mistake[];
};

export type LogEntry = {
  id: number;
  time: string;
  text: string;
  tone: "info" | "success" | "error";
};

export type RecitationOptions = {
  /** null starts search mode: the server finds the place from the audio. */
  chapter: number | null;
  verse: number;
  word: number;
  pageIndex?: number | null;
  hafzLevel: number;
  tajweedLevel: number;
};

export type UseNabrOptions = {
  apiKey: string;
  lang: NabrLanguage;
  baseUrl?: string;
  audioFormat?: AudioFormat;
};

const emptyFeedback = (): RecitationFeedback => ({
  searching: false,
  chapter: 0,
  verse: 0,
  word: 0,
  exitCode: null,
  surahEnded: false,
  confirmed: [],
  pending: [],
  skipped: [],
  substituted: [],
  tajweedMistakes: [],
  letterMistakes: [],
});

const emptySession = (): SessionInfo => ({
  websocketId: null,
  creditsBalance: null,
  sessionId: null,
  startExitCode: null,
  asrCallCount: null,
});

const wordKey = (word: QRCWord) => `${word.chapter}:${word.verse}:${word.word}`;
const mistakeKey = (mistake: Mistake) =>
  `${wordKey(mistake)}:${mistake.letter}:${mistake.error_code ?? mistake.message}`;
const substitutionKey = (item: SubstitutedWord) =>
  `${wordKey(item)}:${item.speech_like}`;

function appendUnique<T>(
  previous: T[],
  incoming: T[] | undefined,
  key: (item: T) => string,
): T[] {
  if (!incoming || incoming.length === 0) return previous;
  const seen = new Set(previous.map(key));
  const added = incoming.filter((item) => !seen.has(key(item)));
  return added.length === 0 ? previous : [...previous, ...added];
}

/**
 * Streams microphone audio to the Nabr WebSocket and exposes the realtime
 * TILAWA_RESULT feedback.
 */
export function useNabr({
  apiKey,
  lang,
  baseUrl = DEFAULT_BASE_URL,
  audioFormat = "wav",
}: UseNabrOptions) {
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [session, setSession] = useState<SessionInfo>(emptySession);
  const [feedback, setFeedback] = useState<RecitationFeedback>(emptyFeedback);
  const [recording, setRecording] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);

  const socketRef = useRef<WebSocket | null>(null);
  const sessionReadyRef = useRef(false);
  const audioContextRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const nodesRef = useRef<{
    source?: MediaStreamAudioSourceNode;
    processor?: ScriptProcessorNode;
    mute?: GainNode;
  }>({});
  const logIdRef = useRef(0);

  const appendLog = useCallback(
    (text: string, tone: LogEntry["tone"] = "info") => {
      const entry: LogEntry = {
        id: ++logIdRef.current,
        time: new Date().toLocaleTimeString(),
        text,
        tone,
      };
      setLog((prev) => [entry, ...prev].slice(0, 60));
    },
    [],
  );

  const stopAudioCapture = useCallback(() => {
    const { source, processor, mute } = nodesRef.current;
    source?.disconnect();
    processor?.disconnect();
    mute?.disconnect();
    nodesRef.current = {};

    const context = audioContextRef.current;
    audioContextRef.current = null;
    void context?.close().catch(() => undefined);

    micStreamRef.current?.getTracks().forEach((track) => track.stop());
    micStreamRef.current = null;

    sessionReadyRef.current = false;
    setRecording(false);
  }, []);

  const startAudioCapture = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: SAMPLE_RATE },
    });
    micStreamRef.current = stream;

    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    audioContextRef.current = context;
    await context.resume();

    const source = context.createMediaStreamSource(stream);
    // Deprecated but universally supported; audio is only forwarded while a
    // session is running, so nothing is buffered before TILAWA_SESSION_STARTED.
    const processor = context.createScriptProcessor(4096, 1, 1);
    const mute = context.createGain();
    mute.gain.value = 0;

    const pending: number[] = [];
    processor.onaudioprocess = (event) => {
      const socket = socketRef.current;
      if (!sessionReadyRef.current || socket?.readyState !== WebSocket.OPEN) {
        return;
      }
      const pcm = floatToPcm16(event.inputBuffer.getChannelData(0));
      for (let i = 0; i < pcm.length; i++) pending.push(pcm[i]);

      while (pending.length >= WAV_CHUNK_SAMPLES) {
        const frame = Int16Array.from(pending.splice(0, WAV_CHUNK_SAMPLES));
        const payload: CheckTilawaAudioPayload = {
          method: WS_METHODS.CHECK_TILAWA_AUDIO,
          audio: pcmToWav(frame),
          client_sent_at_ms: Date.now(),
        };
        socket.send(encode(payload));
      }
    };

    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
    nodesRef.current = { source, processor, mute };
    setRecording(true);
  }, []);

  const handleMessage = useCallback(
    (data: unknown) => {
      if (!(data instanceof ArrayBuffer)) {
        appendLog("বাইনারি নয় এমন মেসেজ পাওয়া গেছে", "error");
        return;
      }

      let message: ServerEvent;
      try {
        message = decode(new Uint8Array(data)) as ServerEvent;
      } catch {
        appendLog("MessagePack মেসেজ ডিকোড করা যায়নি", "error");
        return;
      }

      switch (message.event) {
        case WS_EVENTS.QRC_CLIENT_CONNECTED: {
          setSession((prev) => ({
            ...prev,
            websocketId: message.websocket_id,
            creditsBalance: message.credits_balance ?? null,
          }));
          appendLog(`সংযুক্ত হয়েছে (websocket_id ${message.websocket_id})`, "success");
          break;
        }

        case WS_EVENTS.TILAWA_SESSION_STARTED: {
          const started = message.exit_code === SUCCESS_EXIT_CODE;
          sessionReadyRef.current = started;
          setSession((prev) => ({
            ...prev,
            sessionId: message.session_id,
            startExitCode: message.exit_code,
            asrCallCount: null,
          }));
          if (started) {
            setFeedback(emptyFeedback());
            appendLog(`সেশন শুরু হয়েছে: ${message.session_id}`, "success");
          } else {
            const reason =
              SESSION_START_ERROR_LABELS[message.exit_code] ??
              `exit_code ${message.exit_code}`;
            setErrorMessage(`সেশন শুরু হয়নি — ${reason}`);
            appendLog(`সেশন শুরু হয়নি — ${reason}`, "error");
          }
          break;
        }

        case WS_EVENTS.TILAWA_SESSION_ENDED: {
          sessionReadyRef.current = false;
          setSession((prev) => ({
            ...prev,
            sessionId: message.session_id,
            asrCallCount: message.asr_call_count,
          }));
          stopAudioCapture();
          appendLog(
            `সেশন শেষ হয়েছে (${message.asr_call_count} বার ASR)`,
            "success",
          );
          break;
        }

        case WS_EVENTS.TILAWA_RESULT: {
          const result = message;
          setFeedback((prev) => ({
            searching: result.searching,
            chapter: result.chapter_index ?? prev.chapter,
            verse: result.verse_index ?? prev.verse,
            word: result.word_index ?? prev.word,
            exitCode: result.exit_code,
            surahEnded: prev.surahEnded || result.exit_code === SURAH_ENDED_EXIT_CODE,
            confirmed: appendUnique(prev.confirmed, result.confirmed_words, wordKey),
            pending: result.pending_words ?? [],
            skipped: appendUnique(prev.skipped, result.skipped_words, wordKey),
            substituted: appendUnique(
              prev.substituted,
              result.substituted_words,
              substitutionKey,
            ),
            tajweedMistakes: appendUnique(
              prev.tajweedMistakes,
              result.tajweed_mistakes,
              mistakeKey,
            ),
            letterMistakes: appendUnique(
              prev.letterMistakes,
              result.letter_mistakes,
              mistakeKey,
            ),
          }));

          const confirmed = result.confirmed_words?.length ?? 0;
          const skipped = result.skipped_words?.length ?? 0;
          const issues =
            (result.tajweed_mistakes?.length ?? 0) +
            (result.letter_mistakes?.length ?? 0) +
            (result.substituted_words?.length ?? 0);
          if (confirmed > 0 || skipped > 0 || issues > 0) {
            appendLog(
              `ফলাফল: +${confirmed} নিশ্চিত, ${skipped} বাদ, ${issues} ভুল (exit_code ${result.exit_code})`,
            );
          }
          if (result.exit_code === SURAH_ENDED_EXIT_CODE) {
            appendLog(
              "সূরা শেষ — মূল্যায়ন শেষ হওয়া পর্যন্ত স্ট্রিম চালু রাখুন",
              "success",
            );
          }
          break;
        }

        case WS_EVENTS.KEEP_ALIVE: {
          appendLog("কিপ-অ্যালাইভ");
          break;
        }

        case WS_EVENTS.QRC_ERROR: {
          setErrorMessage(`${message.code}: ${message.message}`);
          appendLog(`${message.code}: ${message.message}`, "error");
          break;
        }

        default:
          break;
      }
    },
    [appendLog, stopAudioCapture],
  );

  const connect = useCallback(() => {
    const key = apiKey.trim();
    if (!key) {
      setErrorMessage("API কী ছাড়া সংযোগ করা যায় না।");
      appendLog("API কী ছাড়া সংযোগ করা যায় না।", "error");
      return;
    }
    const existing = socketRef.current;
    if (
      existing?.readyState === WebSocket.OPEN ||
      existing?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }

    const params = new URLSearchParams({
      api_key: key,
      lang,
      audio_format: audioFormat,
    });
    setStatus("connecting");
    setErrorMessage(null);
    appendLog(
      `সংযোগ করা হচ্ছে ${baseUrl} (lang=${lang}, audio_format=${audioFormat})`,
    );

    const socket = new WebSocket(`${baseUrl}?${params.toString()}`);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      setStatus("connected");
      appendLog("WebSocket খোলা হয়েছে", "success");
    });
    socket.addEventListener("message", (event) => handleMessage(event.data));
    socket.addEventListener("error", () => {
      setErrorMessage("WebSocket-এ সমস্যা — API কী ঠিক আছে কিনা দেখুন।");
      appendLog("WebSocket-এ সমস্যা", "error");
    });
    socket.addEventListener("close", (event) => {
      sessionReadyRef.current = false;
      socketRef.current = null;
      setStatus("closed");
      appendLog(
        `WebSocket বন্ধ হয়েছে (কোড ${event.code}${event.reason ? `: ${event.reason}` : ""})`,
      );
    });
    socketRef.current = socket;
  }, [apiKey, lang, audioFormat, baseUrl, appendLog, handleMessage]);

  const disconnect = useCallback(() => {
    stopAudioCapture();
    const socket = socketRef.current;
    socketRef.current = null;
    socket?.close();
    setFeedback(emptyFeedback());
  }, [stopAudioCapture]);

  const startRecitation = useCallback(
    async (options: RecitationOptions) => {
      const socket = socketRef.current;
      if (socket?.readyState !== WebSocket.OPEN) {
        setErrorMessage("তিলাওয়াত শুরুর আগে প্রথমে সংযুক্ত হোন।");
        appendLog("সংযুক্ত নেই", "error");
        return;
      }

      sessionReadyRef.current = false;
      setErrorMessage(null);
      setFeedback(emptyFeedback());

      const payload: StartTilawaSessionPayload = {
        method: WS_METHODS.START_TILAWA_SESSION,
        hafz_level: options.hafzLevel,
        tajweed_level: options.tajweedLevel,
      };
      if (options.chapter == null) {
        payload.chapter_index = null;
        if (options.pageIndex != null) payload.page_index = options.pageIndex;
        appendLog(
          `সার্চ মোডে সেশন শুরু হচ্ছে (পৃষ্ঠা সংকেত ${options.pageIndex ?? "নেই"})`,
        );
      } else {
        payload.chapter_index = options.chapter;
        payload.verse_index = options.verse;
        payload.word_index = options.word;
        appendLog(
          `সেশন শুরু হচ্ছে ${options.chapter}:${options.verse}:${options.word} থেকে`,
        );
      }
      socket.send(encode(payload));

      try {
        await startAudioCapture();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        setErrorMessage(`মাইক্রোফোন চালু করা যায়নি: ${reason}`);
        appendLog(`মাইক্রোফোন চালু করা যায়নি: ${reason}`, "error");
      }
    },
    [appendLog, startAudioCapture],
  );

  const stopRecitation = useCallback(() => {
    stopAudioCapture();
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      const payload: ResetTilawaSessionPayload = {
        method: WS_METHODS.RESET_TILAWA_SESSION,
      };
      socket.send(encode(payload));
      appendLog("রিসেট পাঠানো হয়েছে — সার্ভার প্রাপ্ত অডিও যাচাই করছে");
    }
  }, [appendLog, stopAudioCapture]);

  const sendKeepAlive = useCallback(() => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(encode({ method: WS_METHODS.KEEP_ALIVE, sent_at: Date.now() }));
  }, []);

  useEffect(
    () => () => {
      stopAudioCapture();
      socketRef.current?.close();
      socketRef.current = null;
    },
    [stopAudioCapture],
  );

  return {
    status,
    session,
    feedback,
    recording,
    errorMessage,
    log,
    connect,
    disconnect,
    startRecitation,
    stopRecitation,
    sendKeepAlive,
    exitCodeLabel:
      feedback.exitCode == null
        ? null
        : (RESULT_EXIT_CODE_LABELS[feedback.exitCode] ?? `exit_code ${feedback.exitCode}`),
  };
}

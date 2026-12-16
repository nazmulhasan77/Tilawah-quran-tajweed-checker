/**
 * নিজস্ব তিলাওয়াত ইঞ্জিন (ব্রাউজার অথবা VPS সার্ভার)।
 *
 * দুই মোড আছে:
 *  - "browser": Whisper ONNX মডেল (transformers.js) সরাসরি ব্রাউজারে চলে।
 *  - "server" : সাম্প্রতিক অডিও-জানালা নিজের VPS-এ WebSocket দিয়ে পাঠানো হয়,
 *               সেখানে faster-whisper ট্রান্সক্রিপ্ট করে শুধু টেক্সট ফেরত দেয়।
 *
 * দুই ক্ষেত্রেই শব্দ মেলানো (alignRecitation) ও `RecitationFeedback` তৈরি
 * একই থাকে, তাই বিদ্যমান QuranReader/UI অপরিবর্তিত।
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { pipeline } from "@huggingface/transformers";
import { fetchVerseWords, verseKey } from "../nabr/quranText";
import { floatToPcm16, pcmToWav } from "../nabr/wav";
import type { LogEntry, RecitationFeedback } from "../nabr/useNabr";
import type { QRCWord } from "../nabr/types";
import { alignRecitation, toExpectedWord, type ExpectedWord, type LocalWordStatus } from "./matchWords";

const SAMPLE_RATE = 16_000;
/** একবারে কত সেকেন্ডের শেষ অডিও ট্রান্সক্রিপ্ট করা হবে (ডিফল্ট)। */
const MAX_WINDOW_SECONDS = 14;
/** কত পরপর ট্রান্সক্রিপ্ট চলবে (ডিফল্ট)। */
const TRANSCRIBE_EVERY_MS = 2500;
/** এতটুকু অডিও না হলে ট্রান্সক্রিপ্ট করা হয় না। */
const MIN_AUDIO_SECONDS = 1.2;

export const DEFAULT_LOCAL_MODEL = "yaltaieh/whisper-base-ar-quran-onnx";

export const LOCAL_MODELS = [
  { id: "yaltaieh/whisper-base-ar-quran-onnx", label: "Whisper base (কুরআন, দ্রুত)" },
  { id: "adel203047/whisper-small-ar-quran-onnx", label: "Whisper small (কুরআন, নির্ভুল)" },
  { id: "onnx-community/whisper-base", label: "Whisper base (সাধারণ আরবি)" },
];

export type LocalDevice = "webgpu" | "wasm";
export type LocalDtype = "fp32" | "q8" | "q4";
export type LocalMode = "browser" | "server";

export type LocalEngineStatus =
  | "idle"
  | "loading"
  | "ready"
  | "recording"
  | "error";

export type LocalRecitationOptions = {
  chapter: number;
  fromVerse: number;
  toVerse: number;
  /** কোথায় computation হবে — ব্রাউজারে না নিজের সার্ভারে। */
  mode?: LocalMode;
  /** server মোডে WebSocket URL, যেমন wss://iqc.butterflydevs.top/asr/ws */
  serverUrl?: string;
  model?: string;
  device?: LocalDevice;
  dtype?: LocalDtype;
  /** সাম্প্রতিক কত সেকেন্ডের অডিও ট্রান্সক্রিপ্ট হবে। */
  windowSeconds?: number;
  /** কত পরপর ট্রান্সক্রিপ্ট হবে (মিলিসেকেন্ড)। */
  intervalMs?: number;
};

type Transcriber = (
  audio: Float32Array,
  options?: { language?: string; task?: string },
) => Promise<{ text: string }>;

type Pending = {
  resolve: (result: { text: string }) => void;
  reject: (error: Error) => void;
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

const toQRC = (word: ExpectedWord): QRCWord => ({
  chapter: word.chapter,
  verse: word.verse,
  word: word.word,
});

export function useLocalRecitation() {
  const [status, setStatus] = useState<LocalEngineStatus>("idle");
  const [feedback, setFeedback] = useState<RecitationFeedback>(emptyFeedback);
  const [recording, setRecording] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [engineReady, setEngineReady] = useState(false);

  const transcriberRef = useRef<Transcriber | null>(null);
  const loadedModeRef = useRef<LocalMode | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const nodesRef = useRef<{
    source?: MediaStreamAudioSourceNode;
    processor?: ScriptProcessorNode;
    mute?: GainNode;
  }>({});
  const chunksRef = useRef<Float32Array[]>([]);
  const bufferedRef = useRef(0);
  const expectedRef = useRef<ExpectedWord[]>([]);
  const statusesRef = useRef<LocalWordStatus[]>([]);
  const cursorRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const busyRef = useRef(false);

  // server মোডের জন্য WebSocket ও একটু-একটা অপেক্ষমাণ অনুরোধ।
  const serverSocketRef = useRef<WebSocket | null>(null);
  const serverPendingRef = useRef<Pending[]>([]);

  // প্রতি রানে বদলানো যাওয়া সেটিং।
  const windowSamplesRef = useRef(MAX_WINDOW_SECONDS * SAMPLE_RATE);
  const minSamplesRef = useRef(MIN_AUDIO_SECONDS * SAMPLE_RATE);
  const intervalRef = useRef(TRANSCRIBE_EVERY_MS);

  const logIdRef = useRef(0);

  const appendLog = useCallback((text: string, tone: LogEntry["tone"] = "info") => {
    const entry: LogEntry = {
      id: ++logIdRef.current,
      time: new Date().toLocaleTimeString(),
      text,
      tone,
    };
    setLog((prev) => [entry, ...prev].slice(0, 60));
  }, []);

  const publishFeedback = useCallback(() => {
    const expected = expectedRef.current;
    if (expected.length === 0) {
      setFeedback(emptyFeedback());
      return;
    }
    const statuses = statusesRef.current;
    const confirmed: QRCWord[] = [];
    const skipped: QRCWord[] = [];
    const pending: QRCWord[] = [];
    for (let i = 0; i < expected.length; i++) {
      if (statuses[i] === "confirmed") confirmed.push(toQRC(expected[i]));
      else if (statuses[i] === "skipped") skipped.push(toQRC(expected[i]));
    }
    const cursor = cursorRef.current;
    if (cursor >= 0 && cursor < expected.length && statuses[cursor] !== "confirmed") {
      pending.push(toQRC(expected[cursor]));
    }
    const current = expected[cursor] ?? expected[expected.length - 1];
    setFeedback({
      ...emptyFeedback(),
      chapter: current.chapter,
      verse: current.verse,
      word: current.word,
      confirmed,
      pending,
      skipped,
    });
  }, []);

  const closeServer = useCallback(() => {
    const socket = serverSocketRef.current;
    serverSocketRef.current = null;
    const pending = serverPendingRef.current;
    serverPendingRef.current = [];
    pending.forEach((item) => item.reject(new Error("সার্ভার সংযোগ বন্ধ")));
    socket?.close();
  }, []);

  /** সার্ভারে প্রত্যাশিত আয়াতের পাঠ পাঠায়, যাতে LLM শোনা টেক্সট ঠিক করতে পারে। */
  const sendServerRef = useCallback(
    (text: string) => {
      const socket = serverSocketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: "ref", text }));
      appendLog(`আয়াত-রেফারেন্স সার্ভারে পাঠানো হয়েছে (${text.length} অক্ষর)`);
    },
    [appendLog],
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

    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setRecording(false);
  }, []);

  const readWindow = useCallback((): Float32Array | null => {
    const maxSamples = windowSamplesRef.current;
    if (bufferedRef.current < minSamplesRef.current) return null;
    const length = Math.min(bufferedRef.current, maxSamples);
    const out = new Float32Array(length);
    let offset = length;
    for (let i = chunksRef.current.length - 1; i >= 0 && offset > 0; i--) {
      const chunk = chunksRef.current[i];
      const take = Math.min(chunk.length, offset);
      offset -= take;
      out.set(chunk.subarray(chunk.length - take), offset);
    }
    return out;
  }, []);

  const transcribeOnce = useCallback(async () => {
    const transcriber = transcriberRef.current;
    const expected = expectedRef.current;
    if (!transcriber || expected.length === 0 || busyRef.current) return;

    const audio = readWindow();
    if (!audio) return;

    busyRef.current = true;
    try {
      const result = await transcriber(audio, { language: "arabic", task: "transcribe" });
      const text = (result?.text ?? "").trim();
      if (!text) return;

      const startIndex = cursorRef.current;
      const alignment = alignRecitation(expected, text, startIndex);

      const merged = statusesRef.current.slice();
      for (let k = startIndex; k < expected.length; k++) {
        const next = alignment.statuses[k];
        if (next === "confirmed") merged[k] = "confirmed";
        else if (next === "skipped" && merged[k] === "none") merged[k] = "skipped";
      }
      statusesRef.current = merged;

      let cursor = 0;
      while (cursor < expected.length && merged[cursor] === "confirmed") cursor++;
      cursorRef.current = Math.min(cursor, expected.length - 1);

      publishFeedback();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      appendLog(`ট্রান্সক্রিপ্ট ব্যর্থ: ${reason}`, "error");
    } finally {
      busyRef.current = false;
    }
  }, [appendLog, publishFeedback, readWindow]);

  const startAudioCapture = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: SAMPLE_RATE },
    });
    micStreamRef.current = stream;

    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    audioContextRef.current = context;
    await context.resume();

    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const mute = context.createGain();
    mute.gain.value = 0;

    processor.onaudioprocess = (event) => {
      const copy = new Float32Array(event.inputBuffer.getChannelData(0));
      chunksRef.current.push(copy);
      bufferedRef.current += copy.length;

      // জানালার বাইরের পুরনো চাঙ্ক বাদ দিই।
      const maxSamples = windowSamplesRef.current;
      while (bufferedRef.current - chunksRef.current[0].length >= maxSamples) {
        bufferedRef.current -= chunksRef.current[0].length;
        chunksRef.current.shift();
      }
    };

    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
    nodesRef.current = { source, processor, mute };
    setRecording(true);
  }, []);

  /** ব্রাউজারে Whisper ONNX পাইপলাইন প্রস্তুত করে। */
  const loadBrowserEngine = useCallback(
    async (options: LocalRecitationOptions): Promise<Transcriber> => {
      const model = options.model ?? DEFAULT_LOCAL_MODEL;
      const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
      const device: LocalDevice = options.device ?? (hasWebGpu ? "webgpu" : "wasm");
      const dtype: LocalDtype = options.dtype ?? (device === "webgpu" ? "q4" : "q8");

      setProgress("মডেল প্রস্তুত হচ্ছে…");
      appendLog(`লোকাল ইঞ্জিন লোড হচ্ছে: ${model} (${device}/${dtype})`);

      const pipe = await pipeline("automatic-speech-recognition", model, {
        device,
        dtype,
        progress_callback: (info: { status?: string; file?: string; progress?: number }) => {
          if (info.status === "progress" && info.progress != null) {
            setProgress(`${info.file ?? "ফাইল"} — ${Math.round(info.progress)}%`);
          } else if (info.status === "ready") {
            setProgress("মডেল প্রস্তুত");
          }
        },
      });

      return pipe as unknown as Transcriber;
    },
    [appendLog],
  );

  /** VPS-এর ASR WebSocket-এ যুক্ত হয়ে একটা transcriber ফাংশন ফেরত দেয়। */
  const createServerTranscriber = useCallback(
    (url: string): Promise<Transcriber> => {
      return new Promise((resolve, reject) => {
        appendLog(`সার্ভার ইঞ্জিনে সংযোগ করা হচ্ছে: ${url}`);
        let socket: WebSocket;
        try {
          socket = new WebSocket(url);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        socket.binaryType = "arraybuffer";
        serverSocketRef.current = socket;

        const transcriber: Transcriber = (audio) =>
          new Promise<{ text: string }>((resolveText, rejectText) => {
            const current = serverSocketRef.current;
            if (!current || current.readyState !== WebSocket.OPEN) {
              rejectText(new Error("সার্ভার সংযোগ নেই"));
              return;
            }
            serverPendingRef.current.push({ resolve: resolveText, reject: rejectText });
            current.send(pcmToWav(floatToPcm16(audio)));
          });

        socket.addEventListener("message", (event) => {
          let payload: {
            type?: string;
            text?: string;
            raw?: string;
            message?: string;
            model?: string;
          };
          try {
            payload = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (payload.type === "ready") {
            appendLog(`সার্ভার প্রস্তুত (${payload.model ?? "মডেল"})`, "success");
            setEngineReady(true);
            setStatus("ready");
            resolve(transcriber);
            return;
          }
          const pending = serverPendingRef.current.shift();
          if (!pending) return;
          if (payload.type === "text") {
            const corrected = payload.text ?? "";
            const raw = payload.raw?.trim();
            if (raw && corrected.trim() && raw !== corrected.trim()) {
              appendLog(`ASR → LLM ঠিক করেছে: ${raw} ⇒ ${corrected.trim()}`, "success");
            }
            pending.resolve({ text: corrected });
          } else if (payload.type === "error") {
            pending.reject(new Error(payload.message ?? "সার্ভার ত্রুটি"));
          }
        });

        socket.addEventListener("error", () => {
          appendLog("সার্ভার WebSocket-এ সমস্যা", "error");
        });
        socket.addEventListener("close", () => {
          serverPendingRef.current.forEach((item) =>
            item.reject(new Error("সার্ভার সংযোগ বন্ধ")),
          );
          serverPendingRef.current = [];
          if (serverSocketRef.current === socket) serverSocketRef.current = null;
          if (transcriberRef.current === transcriber) {
            transcriberRef.current = null;
            loadedModeRef.current = null;
          }
          reject(new Error("সার্ভার সংযোগ বন্ধ হয়েছে"));
        });
      });
    },
    [appendLog],
  );

  const loadEngine = useCallback(
    async (options: LocalRecitationOptions): Promise<Transcriber | null> => {
      if (transcriberRef.current) return transcriberRef.current;
      const mode: LocalMode = options.mode ?? "browser";

      setStatus("loading");
      setErrorMessage(null);

      if (mode === "server") {
        const url = options.serverUrl?.trim();
        if (!url) throw new Error("সার্ভার WebSocket URL দেওয়া হয়নি।");
        setProgress("সার্ভারে সংযোগ হচ্ছে…");
        const transcriber = await createServerTranscriber(url);
        transcriberRef.current = transcriber;
        loadedModeRef.current = mode;
        setProgress(null);
        return transcriber;
      }

      const transcriber = await loadBrowserEngine(options);
      transcriberRef.current = transcriber;
      loadedModeRef.current = mode;
      setEngineReady(true);
      setProgress(null);
      appendLog("লোকাল ইঞ্জিন প্রস্তুত", "success");
      return transcriber;
    },
    [appendLog, createServerTranscriber, loadBrowserEngine],
  );

  const start = useCallback(
    async (options: LocalRecitationOptions) => {
      const mode: LocalMode = options.mode ?? "browser";
      const windowSeconds = options.windowSeconds ?? MAX_WINDOW_SECONDS;
      windowSamplesRef.current = windowSeconds * SAMPLE_RATE;
      minSamplesRef.current = Math.min(windowSeconds, MIN_AUDIO_SECONDS) * SAMPLE_RATE;
      intervalRef.current = options.intervalMs ?? TRANSCRIBE_EVERY_MS;

      // মোড বদলালে পুরনো ইঞ্জিন/সংযোগ বাদ দিই।
      if (loadedModeRef.current && loadedModeRef.current !== mode) {
        closeServer();
        transcriberRef.current = null;
        loadedModeRef.current = null;
        setEngineReady(false);
      }

      setErrorMessage(null);
      setFeedback(emptyFeedback());
      statusesRef.current = [];
      cursorRef.current = 0;
      chunksRef.current = [];
      bufferedRef.current = 0;

      try {
        // প্রত্যাশিত আয়াতের শব্দগুলো আগেই আনি — এটাই আমাদের "সত্য" পাঠ।
        const verses: { chapter: number; verse: number }[] = [];
        for (let verse = options.fromVerse; verse <= options.toVerse; verse++) {
          verses.push({ chapter: options.chapter, verse });
        }
        const lists = await Promise.all(
          verses.map((entry) => fetchVerseWords(entry.chapter, entry.verse)),
        );
        const expected: ExpectedWord[] = [];
        verses.forEach((entry, index) => {
          lists[index].forEach((text, wordIndex) => {
            expected.push(toExpectedWord(entry.chapter, entry.verse, wordIndex + 1, text));
          });
        });
        if (expected.length === 0) {
          throw new Error("নির্বাচিত আয়াতে কোনো শব্দ পাওয়া যায়নি।");
        }
        expectedRef.current = expected;
        statusesRef.current = new Array(expected.length).fill("none");
        appendLog(
          `${verseKey(options.chapter, options.fromVerse)}–${verseKey(
            options.chapter,
            options.toVerse,
          )}: ${expected.length} শব্দ প্রত্যাশিত`,
        );

        const transcriber = await loadEngine(options);
        if (!transcriber) throw new Error("ইঞ্জিন লোড হয়নি।");

        if (mode === "server") {
          sendServerRef(expected.map((word) => word.text).join(" "));
        }

        await startAudioCapture();
        setStatus("recording");
        publishFeedback();

        timerRef.current = window.setInterval(() => {
          void transcribeOnce();
        }, intervalRef.current);
        appendLog(
          mode === "server" ? "শোনা শুরু — VPS সার্ভার" : "শোনা শুরু — ব্রাউজার ইঞ্জিন",
          "success",
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        setStatus("error");
        setErrorMessage(reason);
        appendLog(reason, "error");
        stopAudioCapture();
      }
    },
    [
      appendLog,
      closeServer,
      loadEngine,
      publishFeedback,
      sendServerRef,
      startAudioCapture,
      stopAudioCapture,
      transcribeOnce,
    ],
  );

  const stop = useCallback(() => {
    stopAudioCapture();
    if (serverSocketRef.current) {
      closeServer();
      transcriberRef.current = null;
      loadedModeRef.current = null;
      setEngineReady(false);
      setStatus("idle");
    } else {
      setStatus(transcriberRef.current ? "ready" : "idle");
    }
    appendLog("থামানো হয়েছে");
  }, [appendLog, closeServer, stopAudioCapture]);

  useEffect(
    () => () => {
      stopAudioCapture();
      closeServer();
    },
    [closeServer, stopAudioCapture],
  );

  return {
    status,
    feedback,
    recording,
    errorMessage,
    progress,
    engineReady,
    log,
    start,
    stop,
  };
}

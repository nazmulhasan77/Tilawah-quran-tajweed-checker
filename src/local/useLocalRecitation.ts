/**
 * ব্রাউজারে-চলা নিজস্ব তিলাওয়াত ইঞ্জিন।
 *
 * Nabr-এর মতো কোনো সার্ভারে অডিও পাঠানো হয় না — Whisper ONNX মডেল
 * (transformers.js) সরাসরি ব্রাউজারে (WebGPU, নাহলে WASM) চলে। প্রতিবার
 * সাম্প্রতিক অডিও-জানালা ট্রান্সক্রিপ্ট করে প্রত্যাশিত আয়াতের শব্দের সাথে
 * মিলিয়ে `RecitationFeedback`-এর মতো ফলাফল তৈরি করা হয়, যাতে বিদ্যমান
 * QuranReader/UI কোড অপরিবর্তিত থাকে।
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { pipeline } from "@huggingface/transformers";
import { fetchVerseWords, verseKey } from "../nabr/quranText";
import type { LogEntry, RecitationFeedback } from "../nabr/useNabr";
import type { QRCWord } from "../nabr/types";
import { alignRecitation, toExpectedWord, type ExpectedWord, type LocalWordStatus } from "./matchWords";

const SAMPLE_RATE = 16_000;
/** একবারে কত সেকেন্ডের শেষ অডিও ট্রান্সক্রিপ্ট করা হবে। */
const MAX_WINDOW_SECONDS = 14;
/** কত পরপর ট্রান্সক্রিপ্ট চলবে। */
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
  model?: string;
  device?: LocalDevice;
  dtype?: LocalDtype;
};

type Transcriber = (
  audio: Float32Array,
  options?: { language?: string; task?: string },
) => Promise<{ text: string }>;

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
    const maxSamples = MAX_WINDOW_SECONDS * SAMPLE_RATE;
    if (bufferedRef.current < MIN_AUDIO_SECONDS * SAMPLE_RATE) return null;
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
      const maxSamples = MAX_WINDOW_SECONDS * SAMPLE_RATE;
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

  const loadEngine = useCallback(
    async (options: LocalRecitationOptions): Promise<Transcriber | null> => {
      if (transcriberRef.current) return transcriberRef.current;

      const model = options.model ?? DEFAULT_LOCAL_MODEL;
      const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
      const device: LocalDevice = options.device ?? (hasWebGpu ? "webgpu" : "wasm");
      const dtype: LocalDtype = options.dtype ?? (device === "webgpu" ? "q4" : "q8");

      setStatus("loading");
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

      const transcriber = pipe as unknown as Transcriber;
      transcriberRef.current = transcriber;
      setEngineReady(true);
      setProgress(null);
      appendLog("লোকাল ইঞ্জিন প্রস্তুত", "success");
      return transcriber;
    },
    [appendLog],
  );

  const start = useCallback(
    async (options: LocalRecitationOptions) => {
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

        await startAudioCapture();
        setStatus("recording");
        publishFeedback();

        timerRef.current = window.setInterval(() => {
          void transcribeOnce();
        }, TRANSCRIBE_EVERY_MS);
        appendLog("শোনা শুরু — মাইক চালু", "success");
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        setStatus("error");
        setErrorMessage(reason);
        appendLog(reason, "error");
        stopAudioCapture();
      }
    },
    [appendLog, loadEngine, publishFeedback, startAudioCapture, stopAudioCapture, transcribeOnce],
  );

  const stop = useCallback(() => {
    stopAudioCapture();
    setStatus(transcriberRef.current ? "ready" : "idle");
    appendLog("থামানো হয়েছে");
  }, [appendLog, stopAudioCapture]);

  useEffect(
    () => () => {
      stopAudioCapture();
    },
    [stopAudioCapture],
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

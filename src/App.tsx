import { useCallback, useMemo, useState } from "react";
import { useNabr } from "./nabr/useNabr";
import { useVerseTexts, verseKey } from "./nabr/quranText";
import { QuranReader } from "./nabr/QuranReader";
import {
  TAJWEED_RULES,
  groupMistakes,
  type RuleGroup,
  type TaggedMistake,
} from "./nabr/tajweed";
import { SURAHS, surahLabel, surahVerses } from "./nabr/surahs";
import {
  DEFAULT_LOCAL_MODEL,
  LOCAL_MODELS,
  useLocalRecitation,
  type LocalDevice,
  type LocalEngineStatus,
} from "./local/useLocalRecitation";
import type { NabrLanguage, QRCWord, SubstitutedWord } from "./nabr/types";
import "./App.css";

type WordRef = { chapter: number; verse: number; word: number };
type TextOf = (word: WordRef) => string | undefined;
type Engine = "nabr" | "local" | "server";

const LANGUAGES: { value: NabrLanguage; label: string }[] = [
  { value: "ar", label: "আরবি" },
  { value: "en", label: "ইংরেজি" },
  { value: "es", label: "স্পেনিশ" },
  { value: "tr", label: "তুর্কি" },
  { value: "id", label: "ইন্দোনেশীয়" },
  { value: "ur", label: "উর্দু" },
];

const STATUS_LABELS = {
  idle: "নিষ্ক্রিয়",
  connecting: "সংযোগ হচ্ছে…",
  connected: "সংযুক্ত",
  closed: "সংযোগ বিচ্ছিন্ন",
} as const;

const LOCAL_STATUS_LABELS: Record<LocalEngineStatus, string> = {
  idle: "নিষ্ক্রিয়",
  loading: "লোড হচ্ছে…",
  ready: "প্রস্তুত",
  recording: "শুনছে",
  error: "ত্রুটি",
};

const DEVICES: { value: LocalDevice; label: string }[] = [
  { value: "webgpu", label: "GPU (WebGPU)" },
  { value: "wasm", label: "CPU (WASM)" },
];

const LEGEND: { className: string; label: string }[] = [
  { className: "ayah-word--confirmed", label: "নিশ্চিত শব্দ" },
  { className: "ayah-word--pending", label: "শোনা হচ্ছে" },
  { className: "ayah-word--wrong", label: "তাজবীদ/হরফ ভুল" },
  { className: "ayah-word--substituted", label: "পরিবর্তিত শব্দ" },
  { className: "ayah-word--skipped", label: "বাদ পড়েছে" },
];

function defaultServerUrl(): string {
  const env = import.meta.env.VITE_ASR_WS_URL as string | undefined;
  if (env) return env;
  if (typeof window === "undefined") return "ws://127.0.0.1:8001/ws";
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/asr/ws`;
}

function Words({
  words,
  variant,
  textOf,
}: {
  words: QRCWord[];
  variant: string;
  textOf: TextOf;
}) {
  if (words.length === 0) return <p className="muted small">কিছু নেই</p>;
  return (
    <div className="words">
      {words.map((word, index) => {
        const reference = `${word.chapter}:${word.verse}.${word.word}`;
        const text = textOf(word);
        return (
          <span
            key={`${reference}-${index}`}
            className={`word word--${variant}`}
            title={reference}
          >
            {text && (
              <span className="word__arabic" dir="rtl">
                {text}
              </span>
            )}
            <span className="word__ref">{reference}</span>
          </span>
        );
      })}
    </div>
  );
}

function MistakeItem({
  mistake,
  textOf,
}: {
  mistake: TaggedMistake;
  textOf: TextOf;
}) {
  const reference = `${mistake.chapter}:${mistake.verse}.${mistake.word}`;
  return (
    <li className="issue">
      <div className="issue__head">
        <span className="issue__ref">
          {reference} · ফোনিম {mistake.letter}
        </span>
        <span className="issue__tags">
          <span className="tag tag--kind">
            {mistake.kind === "letter" ? "হরফ" : "তাজবীদ"}
          </span>
          {mistake.error_code && <code className="issue__code">{mistake.error_code}</code>}
        </span>
      </div>
      <div className="issue__body">
        {mistake.speech_like && (
          <span className="arabic" dir="rtl">
            {mistake.speech_like}
          </span>
        )}
        {textOf(mistake) && (
          <span className="muted small">
            প্রত্যাশিত{" "}
            <span className="arabic" dir="rtl">
              {textOf(mistake)}
            </span>
          </span>
        )}
      </div>
      <p className="issue__message">{mistake.message}</p>
    </li>
  );
}

function TajweedGroup({ group, textOf }: { group: RuleGroup; textOf: TextOf }) {
  if (group.mistakes.length === 0) return null;
  return (
    <div className="group">
      <div className="group__title">
        {group.rule.bengali}
        <span className="group__latin">{group.rule.latin}</span>
        <span className="count">{group.mistakes.length}</span>
      </div>
      <p className="muted small">{group.rule.description}</p>
      <ul className="issues">
        {group.mistakes.map((mistake, index) => (
          <MistakeItem
            key={`${mistake.chapter}:${mistake.verse}:${mistake.word}:${mistake.letter}:${index}`}
            mistake={mistake}
            textOf={textOf}
          />
        ))}
      </ul>
    </div>
  );
}

function SubstitutionList({
  items,
  textOf,
}: {
  items: SubstitutedWord[];
  textOf: TextOf;
}) {
  if (items.length === 0) return null;
  return (
    <div className="group">
      <div className="group__title">
        পরিবর্তিত শব্দ
        <span className="count">{items.length}</span>
      </div>
      <ul className="issues">
        {items.map((item) => {
          const reference = `${item.chapter}:${item.verse}.${item.word}`;
          const said = item.said
            ? `${item.said.chapter}:${item.said.verse}.${item.said.word}`
            : "কুরআনের শব্দ নয়";
          return (
            <li key={`${reference}:${item.speech_like}`} className="issue">
              <div className="issue__head">
                <span className="issue__ref">{reference}</span>
                <span className="muted small">পড়া হয়েছে: {said}</span>
              </div>
              <div className="issue__body">
                {item.speech_like && (
                  <span className="arabic" dir="rtl">
                    {item.speech_like}
                  </span>
                )}
                {textOf(item) && (
                  <span className="muted small">
                    প্রত্যাশিত{" "}
                    <span className="arabic" dir="rtl">
                      {textOf(item)}
                    </span>
                  </span>
                )}
              </div>
              <p className="issue__message">{item.message}</p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function App() {
  const [engine, setEngine] = useState<Engine>("local");
  const [apiKey, setApiKey] = useState(import.meta.env.VITE_NABR_API_KEY ?? "");
  const [lang, setLang] = useState<NabrLanguage>("ar");
  const [mode, setMode] = useState<"position" | "search">("position");
  const [chapter, setChapter] = useState(1);
  const [verse, setVerse] = useState(1);
  const [word, setWord] = useState(1);
  const [pageIndex, setPageIndex] = useState("");
  const [hafzLevel, setHafzLevel] = useState(1);
  const [tajweedLevel, setTajweedLevel] = useState(1);
  const [fromVerse, setFromVerse] = useState(1);
  const [toVerse, setToVerse] = useState(7);
  const [localModel, setLocalModel] = useState(DEFAULT_LOCAL_MODEL);
  const [localDevice, setLocalDevice] = useState<LocalDevice>("webgpu");
  const [serverUrl, setServerUrl] = useState(defaultServerUrl);

  const nabr = useNabr({ apiKey, lang });
  const local = useLocalRecitation();
  const isBrowser = engine === "local";
  const isServer = engine === "server";
  const isLocalFamily = isBrowser || isServer;
  const feedback = isLocalFamily ? local.feedback : nabr.feedback;
  const connected = nabr.status === "connected";

  const maxVerses = surahVerses(chapter) || 1;

  const changeChapter = (next: number) => {
    setChapter(next);
    setVerse(1);
    setWord(1);
    setFromVerse(1);
    setToVerse(Math.min(7, surahVerses(next) || 1));
  };

  const readerFrom = Math.min(fromVerse, toVerse, maxVerses);
  const readerTo = Math.max(1, Math.min(Math.max(fromVerse, toVerse), maxVerses));

  const referencedWords = useMemo<WordRef[]>(
    () => [
      ...feedback.confirmed,
      ...feedback.pending,
      ...feedback.skipped,
      ...feedback.substituted,
      ...feedback.tajweedMistakes,
      ...feedback.letterMistakes,
    ],
    [feedback],
  );

  const verseKeys = useMemo(
    () => [...new Set(referencedWords.map((entry) => verseKey(entry.chapter, entry.verse)))],
    [referencedWords],
  );
  const texts = useVerseTexts(verseKeys);
  const textOf = useCallback<TextOf>(
    (target) => texts[verseKey(target.chapter, target.verse)]?.[target.word - 1],
    [texts],
  );

  const tajweedGroups = useMemo(
    () => groupMistakes(feedback.tajweedMistakes, feedback.letterMistakes),
    [feedback.tajweedMistakes, feedback.letterMistakes],
  );
  const activeGroups = tajweedGroups.filter((group) => group.mistakes.length > 0);

  const startNabr = () => {
    void nabr.startRecitation({
      chapter: mode === "search" ? null : chapter,
      verse,
      word,
      pageIndex: pageIndex === "" ? null : Number(pageIndex),
      hafzLevel,
      tajweedLevel,
    });
  };

  const startEngine = () => {
    void local.start({
      chapter,
      fromVerse: readerFrom,
      toVerse: readerTo,
      mode: isServer ? "server" : "browser",
      serverUrl,
      model: localModel,
      device: localDevice,
      // ১ কোর VPS-এ ছোট জানালা দ্রুত ফেরত দেয়; ব্রাউজারে বড় জানালা ঠিক আছে।
      windowSeconds: isServer ? 8 : 14,
      intervalMs: isServer ? 3000 : 2500,
    });
  };

  const engineDescription = isServer ? (
    <>
      নিজস্ব <strong>VPS সার্ভার</strong> ইঞ্জিন — কুরআনের জন্য ফাইন-টিউনড Whisper মডেল
      (faster-whisper) আপনার সার্ভারে চলে, শুধু অডিও-জানালা পাঠানো হয়। Nabr-এর মতো আচরণ,
      কিন্তু প্রতি-অনুরোধে API বিল নেই।
    </>
  ) : isBrowser ? (
    <>
      নিজস্ব <strong>লোকাল</strong> ইঞ্জিন — Whisper ONNX মডেল সরাসরি ব্রাউজারে
      (WebGPU/WASM) চলে, কোনো সার্ভার বা API বিল নেই।
    </>
  ) : (
    <>
      মাইক্রোফোনের অডিও <code>wss://api.qurani.ai/v2</code>-তে পাঠিয়ে নিশ্চিত শব্দ, শোনা
      হচ্ছে এমন শব্দ ও তাজবীদ ভুল রিয়েল-টাইমে দেখানো হয়।
    </>
  );

  return (
    <div className="app">
      <header className="header">
        <div>
          <h1>তিলাওয়াত — কুরআন তাজবীদ চেকার</h1>
          <p className="muted">{engineDescription}</p>
        </div>
        <div className="header__actions">
          <span className={`pill pill--${isLocalFamily ? local.status : nabr.status}`}>
            {isLocalFamily ? LOCAL_STATUS_LABELS[local.status] : STATUS_LABELS[nabr.status]}
          </span>
          {isLocalFamily ? (
            local.recording && <span className="recording">● লাইভ</span>
          ) : connected ? (
            <button type="button" onClick={nabr.disconnect}>
              সংযোগ বিচ্ছিন্ন করুন
            </button>
          ) : (
            <button type="button" className="primary" onClick={nabr.connect}>
              সংযোগ করুন
            </button>
          )}
        </div>
      </header>

      {(isLocalFamily ? local.errorMessage : nabr.errorMessage) && (
        <div className="alert">{isLocalFamily ? local.errorMessage : nabr.errorMessage}</div>
      )}

      <div className="layout">
        <section className="panel">
          <h2>সেশন</h2>

          <div className="field">
            <span>ইঞ্জিন</span>
            <div className="radios">
              <label>
                <input
                  type="radio"
                  name="engine"
                  checked={isBrowser}
                  onChange={() => setEngine("local")}
                />
                ব্রাউজার (ফ্রি)
              </label>
              <label>
                <input
                  type="radio"
                  name="engine"
                  checked={isServer}
                  onChange={() => setEngine("server")}
                />
                সার্ভার (VPS)
              </label>
              <label>
                <input
                  type="radio"
                  name="engine"
                  checked={engine === "nabr"}
                  onChange={() => setEngine("nabr")}
                />
                Nabr API
              </label>
            </div>
          </div>

          <label className="field">
            <span>সূরা</span>
            <select
              value={chapter}
              onChange={(event) => changeChapter(Number(event.target.value))}
            >
              {SURAHS.map((surah) => (
                <option key={surah.number} value={surah.number}>
                  {surah.number}. {surah.bengali} ({surah.arabic}) — {surah.verses} আয়াত
                </option>
              ))}
            </select>
          </label>

          {isLocalFamily ? (
            <>
              {isBrowser && (
                <>
                  <label className="field">
                    <span>মডেল</span>
                    <select
                      value={localModel}
                      onChange={(event) => setLocalModel(event.target.value)}
                    >
                      {LOCAL_MODELS.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>ডিভাইস</span>
                    <select
                      value={localDevice}
                      onChange={(event) => setLocalDevice(event.target.value as LocalDevice)}
                    >
                      {DEVICES.map((entry) => (
                        <option key={entry.value} value={entry.value}>
                          {entry.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {isServer && (
                <label className="field">
                  <span>সার্ভার WebSocket URL</span>
                  <input
                    type="text"
                    value={serverUrl}
                    placeholder="wss://iqc.butterflydevs.top/asr/ws"
                    onChange={(event) => setServerUrl(event.target.value)}
                  />
                </label>
              )}
              <div className="field-grid">
                <label className="field">
                  <span>যে আয়াত থেকে</span>
                  <input
                    type="number"
                    min={1}
                    max={maxVerses}
                    value={fromVerse}
                    onChange={(event) => setFromVerse(Number(event.target.value))}
                  />
                </label>
                <label className="field">
                  <span>যে আয়াত পর্যন্ত</span>
                  <input
                    type="number"
                    min={1}
                    max={maxVerses}
                    value={toVerse}
                    onChange={(event) => setToVerse(Number(event.target.value))}
                  />
                </label>
              </div>
              {local.progress && <p className="muted small">{local.progress}</p>}
              <p className="muted small">
                {isServer ? (
                  <>
                    অডিও-জানালা আপনার VPS-এর ASR সার্ভারে (faster-whisper) পাঠানো হয়, সেখানে
                    ট্রান্সক্রিপ্ট হয়ে শব্দ মিলিয়ে রং দেখানো হয়। সার্ভার সেটআপ: দেখুন{" "}
                    <code>server/README.md</code>।
                  </>
                ) : (
                  <>
                    প্রথমবার মডেল ডাউনলোড হবে (একবারই, ব্রাউজারে ক্যাশ হয়ে থাকে)। GPU না
                    থাকলে ডিভাইস "CPU (WASM)" বাছুন।
                  </>
                )}{" "}
                তাজবীদ-ভুল শনাক্তকরণ পরের ধাপের কাজ — এখন শব্দ মেলানো ও রং দেখানো হচ্ছে।
              </p>
              <div className="buttons">
                <button
                  type="button"
                  className="primary"
                  disabled={local.recording || local.status === "loading"}
                  onClick={startEngine}
                >
                  {local.status === "loading"
                    ? isServer
                      ? "সার্ভারে সংযোগ হচ্ছে…"
                      : "মডেল লোড হচ্ছে…"
                    : "তিলাওয়াত শুরু করুন"}
                </button>
                <button type="button" disabled={!local.recording} onClick={local.stop}>
                  থামান
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="field">
                <span>API কী</span>
                <input
                  type="password"
                  value={apiKey}
                  placeholder="আপনার নাবর API কী"
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </label>
              <p className="muted small">
                সেট থাকলে <code>VITE_NABR_API_KEY</code> থেকে পড়া হয়। কী সরাসরি ব্রাউজার
                থেকে ব্যবহৃত হয়, তাই পেজটি গোপন রাখুন; প্রোডাকশনে নিজের সার্ভার থেকে কী তৈরি
                করুন।
              </p>

              <label className="field">
                <span>বার্তার ভাষা</span>
                <select
                  value={lang}
                  onChange={(event) => setLang(event.target.value as NabrLanguage)}
                >
                  {LANGUAGES.map((entry) => (
                    <option key={entry.value} value={entry.value}>
                      {entry.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="field">
                <span>মোড</span>
                <div className="radios">
                  <label>
                    <input
                      type="radio"
                      name="mode"
                      checked={mode === "position"}
                      onChange={() => setMode("position")}
                    />
                    নির্দিষ্ট অবস্থান থেকে
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="mode"
                      checked={mode === "search"}
                      onChange={() => setMode("search")}
                    />
                    সার্চ মোড
                  </label>
                </div>
              </div>

              {mode === "position" ? (
                <div className="field-grid">
                  <label className="field">
                    <span>আয়াত</span>
                    <input
                      type="number"
                      min={1}
                      max={maxVerses}
                      value={verse}
                      onChange={(event) => setVerse(Number(event.target.value))}
                    />
                  </label>
                  <label className="field">
                    <span>শব্দ</span>
                    <input
                      type="number"
                      min={1}
                      value={word}
                      onChange={(event) => setWord(Number(event.target.value))}
                    />
                  </label>
                </div>
              ) : (
                <label className="field">
                  <span>মুশাফ পৃষ্ঠা সংকেত (ঐচ্ছিক, ১–৬০৪)</span>
                  <input
                    type="number"
                    min={1}
                    max={604}
                    value={pageIndex}
                    placeholder="যেমন ৫০"
                    onChange={(event) => setPageIndex(event.target.value)}
                  />
                </label>
              )}

              <div className="field-grid">
                <label className="field">
                  <span>হিফয লেভেল (১–৩)</span>
                  <input
                    type="number"
                    min={1}
                    max={3}
                    value={hafzLevel}
                    onChange={(event) => setHafzLevel(Number(event.target.value))}
                  />
                </label>
                <label className="field">
                  <span>তাজবীদ লেভেল (১–৫)</span>
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={tajweedLevel}
                    onChange={(event) => setTajweedLevel(Number(event.target.value))}
                  />
                </label>
              </div>
              <p className="muted small">
                তাজবীদ লেভেল ১ — হিফয, তাজবীদ ও উচ্চারণের ভুল মূল্যায়ন করে; লেভেল ২–৫ —
                শুধু হিফয মূল্যায়ন করে।
              </p>

              <div className="buttons">
                <button
                  type="button"
                  className="primary"
                  disabled={!connected || nabr.recording}
                  onClick={startNabr}
                >
                  তিলাওয়াত শুরু করুন
                </button>
                <button type="button" disabled={!nabr.recording} onClick={nabr.stopRecitation}>
                  থামান
                </button>
                {nabr.recording && <span className="recording">● লাইভ</span>}
              </div>
            </>
          )}
        </section>

        <section className="panel panel--grow">
          <h2>তিলাওয়াত ভিউয়ার — আয়াত রং করে দেখানো</h2>

          <div className="reader-title">
            <span className="reader-title__name">{surahLabel(chapter)}</span>
            <span className="muted small">
              আয়াত {readerFrom}–{readerTo}
            </span>
          </div>

          <div className="legend">
            {LEGEND.map((entry) => (
              <span key={entry.className} className="legend__item">
                <span className={`legend__swatch ${entry.className}`} />
                {entry.label}
              </span>
            ))}
          </div>

          <QuranReader
            chapter={chapter}
            fromVerse={readerFrom}
            toVerse={readerTo}
            feedback={feedback}
          />

          <div className="stats">
            <div>
              <span className="stats__label">অবস্থান</span>
              <span className="stats__value">
                {feedback.chapter}:{feedback.verse}.{feedback.word}
              </span>
            </div>
            <div>
              <span className="stats__label">নিশ্চিত</span>
              <span className="stats__value">{feedback.confirmed.length}</span>
            </div>
            <div>
              <span className="stats__label">শোনা হচ্ছে</span>
              <span className="stats__value">{feedback.pending.length}</span>
            </div>
            <div>
              <span className="stats__label">বাদ</span>
              <span className="stats__value">{feedback.skipped.length}</span>
            </div>
            {isLocalFamily ? (
              <div>
                <span className="stats__label">ইঞ্জিন</span>
                <span className="stats__value">{isServer ? "সার্ভার (VPS)" : localDevice}</span>
              </div>
            ) : (
              <>
                <div>
                  <span className="stats__label">exit_code</span>
                  <span className="stats__value">{feedback.exitCode ?? "—"}</span>
                </div>
                <div>
                  <span className="stats__label">ক্রেডিট</span>
                  <span className="stats__value">{nabr.session.creditsBalance ?? "—"}</span>
                </div>
              </>
            )}
          </div>

          {!isLocalFamily && nabr.exitCodeLabel && (
            <p className="muted small">{nabr.exitCodeLabel}</p>
          )}
          {feedback.searching && (
            <div className="badge badge--pending">
              কুরআনে স্থান খোঁজা হচ্ছে — নিচের শোনা শব্দগুলো শুধু সম্ভাব্য (কনফার্ম নয়)।
            </div>
          )}
          {feedback.surahEnded && (
            <div className="badge badge--success">
              সূরার সমাপ্তি — মূল্যায়ন শেষ হওয়া পর্যন্ত স্ট্রিম চালু রাখুন।
            </div>
          )}

          <div className="group">
            <div className="group__title">
              নিশ্চিত শব্দ
              <span className="count">{feedback.confirmed.length}</span>
            </div>
            <Words words={feedback.confirmed} variant="confirmed" textOf={textOf} />
          </div>

          <div className="group">
            <div className="group__title">
              শোনা হচ্ছে (নিশ্চিত নয়)
              <span className="count">{feedback.pending.length}</span>
            </div>
            <Words words={feedback.pending} variant="pending" textOf={textOf} />
          </div>

          <div className="group">
            <div className="group__title">
              বাদ পড়েছে (হিফয)
              <span className="count">{feedback.skipped.length}</span>
            </div>
            <Words words={feedback.skipped} variant="skipped" textOf={textOf} />
          </div>
        </section>

        <section className="panel">
          <h2>তাজবীদ ফিডব্যাক</h2>

          <div className="rules-legend">
            {TAJWEED_RULES.map((rule) => (
              <div key={rule.key} className="rule">
                <div className="rule__head">
                  <span className="rule__name">{rule.bengali}</span>
                  <span className="rule__latin">{rule.latin}</span>
                </div>
                <p className="muted small">{rule.description}</p>
              </div>
            ))}
          </div>

          {activeGroups.length === 0 && (
            <p className="muted small">
              {isLocalFamily
                ? "নিজস্ব ইঞ্জিন এখনো তাজবীদ-ভুল বিশ্লেষণ করে না (পরের ধাপ)। উপরের নিয়মগুলো দেখানো হচ্ছে কোনগুলো আসবে।"
                : "এখনো কোনো তাজবীদ ভুল পাওয়া যায়নি।"}
            </p>
          )}
          {activeGroups.map((group) => (
            <TajweedGroup key={group.rule.key} group={group} textOf={textOf} />
          ))}

          <SubstitutionList items={feedback.substituted} textOf={textOf} />

          <h2>ইভেন্ট লগ</h2>
          {(isLocalFamily ? local.log : nabr.log).length === 0 ? (
            <p className="muted small">এখনো কোনো ইভেন্ট নেই।</p>
          ) : (
            <ul className="log">
              {(isLocalFamily ? local.log : nabr.log).map((entry) => (
                <li key={entry.id} className={`log__item log__item--${entry.tone}`}>
                  <span className="log__time">{entry.time}</span>
                  <span>{entry.text}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default App;

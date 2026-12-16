import { useEffect, useMemo, useRef } from "react";
import { useVerseTexts, verseKey } from "./quranText";
import type { RecitationFeedback } from "./useNabr";

type WordStatus =
  | "wrong"
  | "substituted"
  | "skipped"
  | "confirmed"
  | "pending"
  | "none";

const ref = (chapter: number, verse: number, word: number) =>
  `${chapter}:${verse}:${word}`;

function buildStatusLookup(feedback: RecitationFeedback) {
  const wrong = new Set<string>();
  for (const mistake of [...feedback.tajweedMistakes, ...feedback.letterMistakes]) {
    wrong.add(ref(mistake.chapter, mistake.verse, mistake.word));
  }
  const substituted = new Set(
    feedback.substituted.map((item) => ref(item.chapter, item.verse, item.word)),
  );
  const skipped = new Set(
    feedback.skipped.map((item) => ref(item.chapter, item.verse, item.word)),
  );
  const confirmed = new Set(
    feedback.confirmed.map((item) => ref(item.chapter, item.verse, item.word)),
  );
  const pending = new Set(
    feedback.pending.map((item) => ref(item.chapter, item.verse, item.word)),
  );
  return { wrong, substituted, skipped, confirmed, pending };
}

function statusOf(
  lookup: ReturnType<typeof buildStatusLookup>,
  key: string,
): WordStatus {
  if (lookup.wrong.has(key)) return "wrong";
  if (lookup.substituted.has(key)) return "substituted";
  if (lookup.skipped.has(key)) return "skipped";
  if (lookup.confirmed.has(key)) return "confirmed";
  if (lookup.pending.has(key)) return "pending";
  return "none";
}

export function QuranReader({
  chapter,
  fromVerse,
  toVerse,
  feedback,
}: {
  chapter: number;
  fromVerse: number;
  toVerse: number;
  feedback: RecitationFeedback;
}) {
  const keys = useMemo(() => {
    const list: string[] = [];
    for (let verse = fromVerse; verse <= toVerse; verse++) {
      list.push(verseKey(chapter, verse));
    }
    return list;
  }, [chapter, fromVerse, toVerse]);

  const texts = useVerseTexts(keys);
  const lookup = useMemo(() => buildStatusLookup(feedback), [feedback]);
  const currentKey = useMemo(
    () => ref(feedback.chapter, feedback.verse, feedback.word),
    [feedback.chapter, feedback.verse, feedback.word],
  );
  const currentVerseRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    currentVerseRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [feedback.chapter, feedback.verse]);

  const verses = [];
  for (let verse = fromVerse; verse <= toVerse; verse++) {
    const words = texts[verseKey(chapter, verse)];
    const isCurrentVerse =
      feedback.verse === verse && feedback.chapter === chapter;
    verses.push(
      <div
        key={verse}
        ref={isCurrentVerse ? currentVerseRef : undefined}
        className={`verse${isCurrentVerse ? " verse--current" : ""}`}
      >
        <span className="verse__number">{verse}</span>
        <p className="verse__text" dir="rtl">
          {words ? (
            words.map((text, index) => {
              const wordNumber = index + 1;
              const key = ref(chapter, verse, wordNumber);
              const status = statusOf(lookup, key);
              const isCurrent = key === currentKey;
              return (
                <span
                  key={key}
                  className={`ayah-word ayah-word--${status}${
                    isCurrent ? " ayah-word--current" : ""
                  }`}
                >
                  {text}
                </span>
              );
            })
          ) : (
            <span className="muted small">লোড হচ্ছে…</span>
          )}
        </p>
      </div>,
    );
  }

  return <div className="reader">{verses}</div>;
}

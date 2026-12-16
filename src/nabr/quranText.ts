import { useEffect, useState } from "react";

/** Madani Mushaf word-by-word text (Hafs), used to render chapter/verse/word ids. */
const API_BASE = "https://api.qurancdn.com/api/qdc";

const cache = new Map<string, string[]>();
const inflight = new Map<string, Promise<string[]>>();

export function verseKey(chapter: number, verse: number): string {
  return `${chapter}:${verse}`;
}

/** Fetch the Uthmani words of one verse, in mushaf order. */
export async function fetchVerseWords(
  chapter: number,
  verse: number,
): Promise<string[]> {
  const key = verseKey(chapter, verse);
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = inflight.get(key);
  if (pending) return pending;

  const request = (async () => {
    const response = await fetch(
      `${API_BASE}/verses/by_key/${key}?words=true&word_fields=text_uthmani`,
    );
    if (!response.ok) {
      throw new Error(`Quran text request failed (${response.status})`);
    }
    const data = (await response.json()) as {
      verse?: {
        words?: { position: number; char_type_name: string; text_uthmani: string }[];
      };
    };
    const words = (data.verse?.words ?? [])
      .filter((entry) => entry.char_type_name === "word")
      .sort((a, b) => a.position - b.position)
      .map((entry) => entry.text_uthmani);
    cache.set(key, words);
    return words;
  })();

  inflight.set(key, request);
  try {
    return await request;
  } finally {
    inflight.delete(key);
  }
}

/**
 * Resolve verse text for the given `chapter:verse` keys.
 * Missing verses are fetched once and added to the returned map.
 */
export function useVerseTexts(keys: string[]): Record<string, string[]> {
  const [texts, setTexts] = useState<Record<string, string[]>>({});
  const signature = keys.join("|");

  useEffect(() => {
    const missing = signature.split("|").filter((key) => key && !cache.has(key));
    if (missing.length === 0) {
      return;
    }

    let cancelled = false;
    void Promise.allSettled(
      missing.map(async (key) => {
        const [chapter, verse] = key.split(":").map(Number);
        return [key, await fetchVerseWords(chapter, verse)] as const;
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, string[]> = {};
      for (const result of results) {
        if (result.status === "fulfilled") {
          next[result.value[0]] = result.value[1];
        }
      }
      if (Object.keys(next).length > 0) {
        setTexts((prev) => ({ ...prev, ...next }));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [signature]);

  return texts;
}

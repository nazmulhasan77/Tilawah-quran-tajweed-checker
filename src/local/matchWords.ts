/**
 * শোনা ট্রান্সক্রিপ্টকে প্রত্যাশিত (কুরআনের) শব্দের সাথে মেলানো।
 *
 * লাইভ অবস্থায় প্রতিবার সাম্প্রতিক অডিও-জানালা ট্রান্সক্রিপ্ট করে মেলানো হয়,
 * তাই `startIndex` হিসেবে শেষ নিশ্চিত শব্দের পরের অবস্থান দেওয়া হয়। মেলানো
 * লোভী (greedy) কিন্তু সামনে-পিছনে কিছু দূর তাকায়, যাতে ছোট একটা ভুল/অতিরিক্ত
 * শব্দ পুরো সিরিজকে না ভেঙে দেয়।
 */
import { normalizeArabic } from "./arabic";

export type LocalWordStatus = "confirmed" | "pending" | "skipped" | "none";

export type ExpectedWord = {
  chapter: number;
  verse: number;
  word: number;
  /** উছমানি পাঠ, দেখানোর জন্য। */
  text: string;
  /** তুলনার জন্য নরমালাইজড রূপ। */
  norm: string;
};

/** একটি শব্দ বানাতে সাহায্যকারী। */
export function toExpectedWord(
  chapter: number,
  verse: number,
  word: number,
  text: string,
): ExpectedWord {
  return { chapter, verse, word, text, norm: normalizeArabic(text) };
}

/** লেভেনশটাইন দূরত্ব (সম্পাদনা সংখ্যা)। */
function levenshtein(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  let previous = new Array<number>(m + 1);
  let current = new Array<number>(m + 1);
  for (let j = 0; j <= m; j++) previous[j] = j;

  for (let i = 1; i <= n; i++) {
    current[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[m];
}

/** 0..1 — 1 মানে হুবহু এক। */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const distance = levenshtein(a, b);
  return 1 - distance / Math.max(a.length, b.length);
}

/** এই স্কোরের নিচে মিল ধরা হয় না। */
export const MATCH_THRESHOLD = 0.72;

/** সামনে কত শব্দ পর্যন্ত তাকাবে (ছোট ভুল এড়াতে)। */
const HEARD_LOOKAHEAD = 4;
const EXPECTED_LOOKAHEAD = 3;

export type Alignment = {
  /** প্রতিটি প্রত্যাশিত শব্দের অবস্থা (সূচি মিলিয়ে)। */
  statuses: LocalWordStatus[];
  /** এখন যে শব্দে আছি তার সূচি; সব শেষ হলে শেষ শব্দ। */
  cursor: number;
};

/**
 * `transcript` (শোনা টেক্সট) কে `expected`-এর সাথে মেলায়, `startIndex` থেকে শুরু করে।
 */
export function alignRecitation(
  expected: ExpectedWord[],
  transcript: string,
  startIndex = 0,
): Alignment {
  const total = expected.length;
  const statuses: LocalWordStatus[] = new Array(total).fill("none");
  const heard = transcript.length > 0 ? transcript.split(/\s+/).map(normalizeArabic) : [];
  const tokens = heard.filter((token) => token.length > 0);

  let i = Math.max(0, Math.min(startIndex, total));
  let j = 0;

  while (i < total && j < tokens.length) {
    if (similarity(expected[i].norm, tokens[j]) >= MATCH_THRESHOLD) {
      statuses[i] = "confirmed";
      i++;
      j++;
      continue;
    }

    // শোনা ধারায় সামনে গিয়ে expected[i] খুঁজি (অতিরিক্ত/ভুল শব্দ এড়াতে)।
    let heardHit = -1;
    for (let k = j + 1; k < tokens.length && k <= j + HEARD_LOOKAHEAD; k++) {
      if (similarity(expected[i].norm, tokens[k]) >= MATCH_THRESHOLD) {
        heardHit = k;
        break;
      }
    }

    // expected-এ সামনে গিয়ে tokens[j] খুঁজি (বাদ পড়া শব্দ শনাক্ত করতে)।
    let expectedHit = -1;
    for (let k = i + 1; k < total && k <= i + EXPECTED_LOOKAHEAD; k++) {
      if (similarity(expected[k].norm, tokens[j]) >= MATCH_THRESHOLD) {
        expectedHit = k;
        break;
      }
    }

    if (heardHit !== -1 && (expectedHit === -1 || heardHit - j <= expectedHit - i)) {
      j = heardHit;
    } else if (expectedHit !== -1) {
      for (let k = i; k < expectedHit; k++) statuses[k] = "skipped";
      i = expectedHit;
    } else {
      break;
    }
  }

  const cursor = i >= total ? total - 1 : i;
  if (i < total && j < tokens.length) {
    // এখনকার শব্দ শোনা হচ্ছে কিন্তু নিশ্চিত হয়নি।
    statuses[i] = "pending";
  }

  return { statuses, cursor: Math.max(0, cursor) };
}

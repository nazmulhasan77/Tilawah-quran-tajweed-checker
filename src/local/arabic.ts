/**
 * আরবি টেক্সট তুলনার জন্য প্রস্তুত করা।
 *
 * ASR মডেল প্রায়ই ইমলাই (বানানভিত্তিক) আরবিতে লেখে, অন্যদিকে কুরআনের পাঠ
 * উছমানি লিপিতে — তাতে হরকত, সুকুন, ছোট হরফ, আলিফ মাকসুরা ইত্যাদি আলাদা হয়।
 * তাই সরাসরি মেলানো যায় না। এখানে দুই দিককেই একই সরল রূপে নামানো হয়:
 * হরকত/তানভীন/Quranic মার্ক + তাতবীিল বাদ, আলিফ-হামজা রূপ এক করা, ة->ه,
 * ى/ئ->ي, ؤ->و।
 */

/** সব কম্বাইনিং মার্ক (Mn/Me) এবং তাতবীিল (ــ) সরিয়ে ফেলে। */
const DIACRITICS = /[\p{Mn}\p{Me}\u0640]/gu;

/** কেবল আরবি হরফ (হামজা থেকে ইয়া পর্যন্ত মূল ব্লক)। */
const ARABIC_LETTERS = /[^\u0621-\u064A]+/g;

export function stripDiacritics(text: string): string {
  return text.replace(DIACRITICS, "");
}

function unifyLetters(text: string): string {
  return text
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627") // آ أ إ ٱ -> ا
    .replace(/[\u0649\u0626]/g, "\u064A") // ى ئ -> ي
    .replace(/\u0624/g, "\u0648") // ؤ -> و
    .replace(/\u0629/g, "\u0647"); // ة -> ه
}

/** পুরো টেক্সট নরমালাইজ করে, হরফ ছাড়া বাকি সব বাদ দিয়ে। */
export function normalizeArabic(text: string): string {
  return unifyLetters(stripDiacritics(text));
}

/** নরমালাইজ করে শব্দে ভাগ করে (যেকোনো অ-আরবি অক্ষর বিভাজক)। */
export function tokenizeArabic(text: string): string[] {
  return normalizeArabic(text)
    .split(ARABIC_LETTERS)
    .filter((token) => token.length > 0);
}

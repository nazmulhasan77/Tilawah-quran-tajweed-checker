import type { Mistake } from "./types";

/**
 * Nabr reports tajweed mistakes with a stable `error_code` (plus a localized
 * `message`). The exact id list is not published, so each mistake is classified
 * by matching known rule keywords in the code and the message text; anything
 * unrecognised keeps its raw code and shows under "অন্যান্য".
 */
export type TajweedRuleKey =
  | "ghunnah"
  | "madd"
  | "qalqalah"
  | "ikhfa"
  | "idgham"
  | "iqlab"
  | "izhar"
  | "tafkheem"
  | "tarqeeq"
  | "makhraj"
  | "other";

export type TajweedRule = {
  key: TajweedRuleKey;
  bengali: string;
  latin: string;
  description: string;
};

export const TAJWEED_RULES: TajweedRule[] = [
  {
    key: "ghunnah",
    bengali: "গুন্নাহ",
    latin: "Ghunnah",
    description: "নাসিকা থেকে অনুনাসিক ধ্বনি; নূন/মীম মুশাদ্দাদ ও ইদগামে আবশ্যক।",
  },
  {
    key: "madd",
    bengali: "মাদ",
    latin: "Madd",
    description: "দীর্ঘ টান — দুই, চার বা ছয় হারাকাত পরিমাণ।",
  },
  {
    key: "qalqalah",
    bengali: "কলকলাহ",
    latin: "Qalqalah",
    description: "ق ط ب ج د সাকিনে অনুরণন বা ঝাঁকুনি।",
  },
  {
    key: "ikhfa",
    bengali: "ইখফা",
    latin: "Ikhfa",
    description: "নূন সাকিন/তানভীনের পর নির্দিষ্ট হরফে গোপন ধ্বনি ও গুন্নাহ।",
  },
  {
    key: "idgham",
    bengali: "ইদগাম",
    latin: "Idgham",
    description: "নূন সাকিন/তানভীন পরের হরফে মিশে যাওয়া।",
  },
  {
    key: "iqlab",
    bengali: "ইক্বলাব",
    latin: "Iqlab",
    description: "ব-এর আগে নূন সাকিন/তানভীন মীম হয়ে যাওয়া।",
  },
  {
    key: "izhar",
    bengali: "ইযহার",
    latin: "Izhar",
    description: "নূন সাকিন/তানভীন গুন্নাহ ছাড়া স্পষ্টভাবে উচ্চারণ।",
  },
  {
    key: "tafkheem",
    bengali: "তাফখীম",
    latin: "Tafkheem",
    description: "ভারী/মোটা উচ্চারণ (বিশেষত রা ও লাম)।",
  },
  {
    key: "tarqeeq",
    bengali: "তারকীক",
    latin: "Tarqeeq",
    description: "হালকা/চিকন উচ্চারণ।",
  },
  {
    key: "makhraj",
    bengali: "মাখরাজ ও হরফ",
    latin: "Makhraj",
    description: "হরফের উচ্চারণস্থল ও সিফাত জনিত ভুল।",
  },
  {
    key: "other",
    bengali: "অন্যান্য",
    latin: "Other",
    description: "উপরের তালিকায় না পড়া অন্য তাজবীদ ভুল।",
  },
];

const RULE_KEYWORDS: { key: Exclude<TajweedRuleKey, "other">; keywords: string[] }[] = [
  {
    key: "ghunnah",
    keywords: ["ghunnah", "gunnah", "ghunna", "gunna", "gonnah", "nasal", "غنة"],
  },
  { key: "qalqalah", keywords: ["qalqalah", "qalqala", "kalqalah", "قلقلة"] },
  { key: "ikhfa", keywords: ["ikhfa", "ikhfaa", "ekhfa", "إخفاء"] },
  { key: "idgham", keywords: ["idgham", "idghaam", "edgham", "إدغام"] },
  { key: "iqlab", keywords: ["iqlab", "iqlaab", "eqlab", "إقلاب"] },
  { key: "izhar", keywords: ["izhar", "izhaar", "إظهار"] },
  { key: "madd", keywords: ["madd", "maddah", "madah", "elongation", "مد"] },
  { key: "tafkheem", keywords: ["tafkheem", "tafkhim", "tafkhīm", "تفخيم"] },
  { key: "tarqeeq", keywords: ["tarqeeq", "tarqiq", "ترقيق"] },
  {
    key: "makhraj",
    keywords: ["makhraj", "makharij", "articulation", "phonetic", "harf", "مخرج"],
  },
];

/** Which tajweed rule a mistake belongs to. */
export function classifyMistake(
  mistake: Mistake,
  kind: "tajweed" | "letter",
): TajweedRuleKey {
  const haystack = `${mistake.error_code ?? ""} ${mistake.message}`.toLowerCase();
  for (const entry of RULE_KEYWORDS) {
    if (entry.keywords.some((keyword) => haystack.includes(keyword))) {
      return entry.key;
    }
  }
  return kind === "letter" ? "makhraj" : "other";
}

export type TaggedMistake = Mistake & {
  kind: "tajweed" | "letter";
  rule: TajweedRuleKey;
};

export type RuleGroup = {
  rule: TajweedRule;
  mistakes: TaggedMistake[];
};

/** Group every mistake under its rule, keeping the rule order of TAJWEED_RULES. */
export function groupMistakes(
  tajweed: Mistake[],
  letters: Mistake[],
): RuleGroup[] {
  const tagged: TaggedMistake[] = [
    ...tajweed.map((mistake) => ({
      ...mistake,
      kind: "tajweed" as const,
      rule: classifyMistake(mistake, "tajweed"),
    })),
    ...letters.map((mistake) => ({
      ...mistake,
      kind: "letter" as const,
      rule: classifyMistake(mistake, "letter"),
    })),
  ];

  return TAJWEED_RULES.map((rule) => ({
    rule,
    mistakes: tagged.filter((mistake) => mistake.rule === rule.key),
  }));
}

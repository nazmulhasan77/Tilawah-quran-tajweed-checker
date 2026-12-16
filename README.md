# Tilawah — Quran Tajweed Checker

A React + TypeScript + Vite client for the [Nabr](https://api.qurani.ai) streaming
API. It captures the microphone, streams 16 kHz mono audio to
`wss://api.qurani.ai/v2`, and displays the realtime `TILAWA_RESULT` feedback:
confirmed words, words being heard (pending), skipped words, substitutions, and
tajweed / letter mistakes.

## Setup

```bash
npm install
npm run dev
```

Paste your Nabr API key in the sidebar, or set it once via an env var:

```bash
# .env.local
VITE_NABR_API_KEY="your-api-key"
```

> The key is sent from the browser (the API takes it as a WebSocket query
> parameter). Anyone who can open this page can reuse it, so keep the page
> private and proxy the socket from your own backend for production.

## Using the app

1. **Connect** — opens the WebSocket with `api_key`, `lang`, and
   `audio_format=wav`. `QRC_CLIENT_CONNECTED` gives you `websocket_id` and
   `credits_balance`.
2. **Start recitation** — sends `START_TILAWA_SESSION` and then streams the
   microphone. Audio only starts flowing once `TILAWA_SESSION_STARTED` reports
   `exit_code 6`; anything sent earlier is dropped by the server.
   - *Start at a position*: `chapter_index` / `verse_index` / `word_index`.
   - *Search mode*: `chapter_index: null`, plus an optional Madani Mushaf
     `page_index` hint (1–604). The reciter may start anywhere in the Quran.
3. **Stop** — stops the microphone and sends `RESET_TILAWA_SESSION`, so the
   server checks the audio it already received before ending the session.

The **Event log** panel shows the decoded server messages; the **Live feedback**
panel shows the recitation state.

## How it is put together

| File | Role |
| --- | --- |
| [src/nabr/types.ts](src/nabr/types.ts) | MessagePack payloads, server events, exit-code labels |
| [src/nabr/wav.ts](src/nabr/wav.ts) | 16 kHz mono conversion and WAV framing (200 ms chunks) |
| [src/nabr/useNabr.ts](src/nabr/useNabr.ts) | WebSocket lifecycle, microphone capture, feedback state |
| [src/nabr/quranText.ts](src/nabr/quranText.ts) | Resolves `chapter:verse:word` ids to Uthmani word text |
| [src/App.tsx](src/App.tsx) | Controls and realtime display |

Audio details: 16 kHz, mono, one complete 200 ms WAV file (3 200 samples) per
`CHECK_TILAWA_AUDIO` message. Each message is decoded on its own, so a file is
never split across messages and no WebM/Ogg container is used.

Word text is looked up from the Hafs word-by-word edition via
`api.qurancdn.com`; if that request fails the chips fall back to showing the
`chapter:verse.word` reference only.

## Notes from the API docs

- `pending_words` is a full list on every result — it replaces the previous one
  and is tentative, not a confirmation. It can be empty during normal
  recitation, and it stays at its last value when nothing is matched.
- A confirmed word is reported once, in `confirmed_words` or `skipped_words`.
  Its tajweed mistakes, letter mistakes, or substitution usually arrive a few
  results later; if it leaves the audio window first, no mistakes are reported.
- `exit_code`: `6` nothing new confirmed, `7` no match near the current position
  or ASR timeout (session stays active), `8` end of surah — keep streaming until
  `8` arrives, about 2 seconds after the last word.
- Search mode: every result carries `searching` until the place is found. While
  searching, the mistake lists are empty and `pending_words` is only a
  candidate. `searching` never returns to `true`; reset and start again to
  search anew.
- `lang` is required and must be one of `ar`, `en`, `es`, `tr`, `id`, `ur`;
  anything else is accepted then closed with `QRC_ERROR`/`validation_error`.

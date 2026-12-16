# Tilawah ASR সার্ভার

তাজবীদ চেকারের নিজস্ব ASR সার্ভিস — Nabr-এর মতো আচরণ, কিন্তু মডেল আপনার নিজের
VPS-এ (CPU) চলে, তাই প্রতি-অনুরোধে API বিল নেই।

- মডেল: `OdyAsh/faster-whisper-base-ar-quran` (CTranslate2, কুরআনের জন্য ফাইন-টিউনড)
- ইনফারেন্স: `faster-whisper` — CPU (int8) বা Apple GPU/MPS (float16); `ASR_DEVICE` দিয়ে বেছে নিন
- পরিবহন: WebSocket `/ws` — ক্লায়েন্ট WAV জানালা পাঠায়, সার্ভার টেক্সট ফেরত দেয়
- শব্দ মেলানো/রং করা ব্রাউজারেই হয় (এই সার্ভিস শুধু ট্রান্সক্রিপ্ট করে)

## এক কমান্ডে ডেপ্লয় (VPS-এ root হিসেবে)

লোকাল মেশিন থেকে `server/` ফোল্ডারটা VPS-এ পাঠিয়ে তারপর স্ক্রিপ্ট চালান:

```bash
scp -P 22022 -r server root@203.161.47.159:/opt/tilawah-asr
ssh -p 22022 root@203.161.47.159 'bash /opt/tilawah-asr/deploy.sh'
```

## ম্যানুয়াল ডেপ্লয়

```bash
# ১) ফাইল কপি
scp -P 22022 -r server root@203.161.47.159:/opt/tilawah-asr

# ২) VPS-এ ঢুকে
ssh -p 22022 root@203.161.47.159

apt-get update && apt-get install -y python3-venv
cd /opt/tilawah-asr
python3 -m venv .venv
.venv/bin/pip install -U pip
.venv/bin/pip install -r requirements.txt

# ৩) systemd সার্ভিস
cp tilawah-asr.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now tilawah-asr
systemctl status tilawah-asr --no-pager

# ৪) nginx — iqc.butterflydevs.top-এর 443 ব্লকে nginx-asr.conf-এর location যোগ করুন
nginx -t && systemctl reload nginx

# ৫) যাচাই
curl -s http://127.0.0.1:8001/health
```

## কনফিগারেশন (পরিবেশ ভেরিয়েবল)

| ভেরিয়েবল | ডিফল্ট | অর্থ |
| --- | --- | --- |
| `ASR_MODEL` | `OdyAsh/faster-whisper-base-ar-quran` | HF মডেল আইডি/লোকাল পাথ |
| `ASR_DEVICE` | `auto` | `cpu` / `mps` (Apple GPU) / `auto` (GPU থাকলে GPU, নইলে CPU) |
| `ASR_COMPUTE` | (খালি) | ফাঁকা রাখলে ডিভাইস অনুযায়ী স্বয়ংক্রিয়: mps→`float16`, cpu→`int8` |
| `ASR_THREADS` | `1` | CPU থ্রেড (এই VPS-এ ১ কোর, তাই ১) |
| `ASR_LANGUAGE` | `ar` | ভাষা |

মডেল বদলাতে `systemctl edit tilawah-asr` বা service ফাইলের `Environment=` লাইন বদলে
`systemctl restart tilawah-asr`।

## Frontend-এ সংযোগ

ডিফল্টভাবে অ্যাপ একই ডোমেইনের `/asr/ws`-এ যুক্ত হয়
(`wss://iqc.butterflydevs.top/asr/ws`)। আলাদা হোস্ট হলে বিল্ডের আগে:

```bash
echo 'VITE_ASR_WS_URL=wss://iqc.butterflydevs.top/asr/ws' > .env.production.local
npm run build
```

## পারফরম্যান্স নোট (১ vCPU, ২ GB RAM)

- `base` মডেল int8-এ ৮ সেকেন্ডের জানালা প্রায় ২–৪ সেকেন্ডে ট্রান্সক্রিপ্ট করে।
  ক্লায়েন্ট ৮ সেকেন্ড জানালা / ৩ সেকেন্ড পরপর পাঠায়, তাই প্রায় রিয়েল-টাইম।
- মেমরি কম হলে service ফাইলে `MemoryMax` কমানো/বাড়ানো যায়; `dmesg | grep -i oom`
  দিয়ে OOM পরীক্ষা করুন।
- কোনো কারণে মডেল লোড না হলে `ASR_MODEL=Systran/faster-whisper-base` দিয়ে চালান
  (সাধারণ আরবি, কম নির্ভুল)।

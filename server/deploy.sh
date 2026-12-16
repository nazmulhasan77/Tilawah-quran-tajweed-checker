#!/usr/bin/env bash
# VPS-এ (root হিসেবে) চালান। ধরে নেয় ফাইলগুলো /opt/tilawah-asr-এ কপি করা আছে।
set -euo pipefail

DIR=/opt/tilawah-asr
cd "$DIR"

echo "==> প্যাকেজ ইনস্টল"
apt-get update -y
apt-get install -y python3-venv

echo "==> ভার্চুয়াল এনভায়রনমেন্ট"
python3 -m venv .venv
.venv/bin/pip install -U pip
.venv/bin/pip install -r requirements.txt

echo "==> systemd সার্ভিস"
cp tilawah-asr.service /etc/systemd/system/tilawah-asr.service
systemctl daemon-reload
systemctl enable tilawah-asr
systemctl restart tilawah-asr
sleep 2
systemctl status tilawah-asr --no-pager || true

echo "==> স্বাস্থ্য পরীক্ষা"
curl -s http://127.0.0.1:8001/health || echo "এখনো প্রস্তুত নয় — প্রথমবার মডেল ডাউনলোড হচ্ছে, লগ দেখুন: journalctl -u tilawah-asr -f"

echo "==> শেষ ধাপ: iqc.butterflydevs.top-এর 443 ব্লকে nginx-asr.conf-এর location যোগ করে"
echo "    nginx -t && systemctl reload nginx   চালান।"

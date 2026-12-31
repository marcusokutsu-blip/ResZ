#!/usr/bin/env python3
"""Deterministic telemetry.csv and server.log (seed 42)."""
import datetime
import math
import os
import random
import sys

out_dir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "corpus", "text")
os.makedirs(out_dir, exist_ok=True)
rng = random.Random(42)

with open(os.path.join(out_dir, "telemetry.csv"), "w") as f:
    f.write("timestamp,sensor_id,region,temp_c,humidity_pct,pressure_hpa,voltage_v,status\n")
    t = datetime.datetime(2026, 12, 1, 0, 0, 0)
    regions = ["us-west-1", "us-west-2", "us-east-1", "eu-central-1"]
    statuses = ["OK", "OK", "OK", "OK", "OK", "WARN", "CALIB"]
    temps = [20.0 + i * 0.5 for i in range(16)]
    for i in range(15000):
        sid = i % 16
        temps[sid] += rng.gauss(0, 0.15)
        hum = 45.0 + 15.0 * math.sin(i / 500.0) + rng.gauss(0, 0.8)
        pres = 1013.2 + rng.gauss(0, 0.4)
        volt = 3.30 + rng.gauss(0, 0.02)
        st = rng.choice(statuses)
        ts = (t + datetime.timedelta(seconds=i * 5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        f.write(f"{ts},SEN-{sid:03d},{regions[sid % 4]},{temps[sid]:.2f},{hum:.1f},{pres:.1f},{volt:.3f},{st}\n")

paths = [
    "/api/v1/status",
    "/api/v1/items",
    "/api/v1/search?q=widget",
    "/assets/app.js",
    "/assets/style.css",
    "/index.html",
    "/api/v1/auth/refresh",
    "/metrics",
]
methods = ["GET", "GET", "GET", "GET", "POST", "HEAD"]
codes = [200, 200, 200, 200, 200, 304, 201, 404, 500]
uas = [
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    "curl/8.14.1",
    "Go-http-client/2.0",
]
with open(os.path.join(out_dir, "server.log"), "w") as f:
    t = datetime.datetime(2026, 12, 30, 8, 0, 0)
    for i in range(6000):
        ip = f"10.{rng.randint(0, 3)}.{rng.randint(1, 40)}.{rng.randint(1, 254)}"
        ts = (t + datetime.timedelta(milliseconds=i * 180)).strftime("%d/%b/%Y:%H:%M:%S +0000")
        m = rng.choice(methods)
        p = rng.choice(paths)
        if p == "/api/v1/items":
            p += f"/{rng.randint(1000, 9999)}"
        c = rng.choice(codes)
        sz = rng.randint(120, 48000) if c == 200 else rng.randint(0, 512)
        ua = rng.choice(uas)
        rt = abs(rng.gauss(0.025, 0.015))
        f.write(f'{ip} - - [{ts}] "{m} {p} HTTP/1.1" {c} {sz} "-" "{ua}" {rt:.4f}\n')
print("Generated CSV and server.log")

// k6 soak for the Kafka event bus (docs/runbooks/kafka-soak.md, issue #41).
//
// Drives sales through the real sync path: POST /v1/sync/commands, signed as a POS terminal, so the API writes the
// outbox in the sale transaction and the workers relay it to Kafka. The script never signs anything itself (k6 has no
// Ed25519 and the device key must not reach the load host). The signer (scripts/load/soak-signer.mts, run next to the
// staging API) answers POST {SOAK_SIGN_URL}/sign with the exact body and the signature headers for one command batch of
// one VU's device, keeping that device's hash chain. `acked: false` makes it sign the last command again, so a lost
// answer never leaves a gap in the chain. See the runbook, part 2.
//
// Rates are given in events/s and converted to sales/s with SOAK_EVENTS_PER_SALE (measured on the pilot, not assumed).
//
//   k6 run infra/load/kafka-soak.js                                  # 24 h, the real soak
//   SOAK_DURATION_S=120 SOAK_BURST_EVERY_S=60 SOAK_BURST_LEN_S=20 \
//     k6 run infra/load/kafka-soak.js                                # short smoke
//
// No secret is read or printed here. The signer and the API URLs are the only inputs.

// k6 provides these modules and globals at run time; they are not npm packages.
/* eslint-disable import-x/no-unresolved */
/* global __ENV, __VU, __ITER */
import { check } from "k6";
import http from "k6/http";

const int = (name, fallback) => {
  const raw = __ENV[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
};

const BASE_URL = (__ENV.SOAK_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
const SIGN_URL = (__ENV.SOAK_SIGN_URL || "http://127.0.0.1:9099").replace(/\/+$/, "");

const DURATION_S = int("SOAK_DURATION_S", 24 * 3600);
const SUSTAINED_EVENTS_PER_S = int("SOAK_SUSTAINED_EVENTS_PER_S", 100);
const BURST_EVENTS_PER_S = int("SOAK_BURST_EVENTS_PER_S", 300);
const BURST_EVERY_S = Math.max(1, int("SOAK_BURST_EVERY_S", 3600));
const BURST_LEN_S = int("SOAK_BURST_LEN_S", 300);
const BURST_OFFSET_S = int("SOAK_BURST_OFFSET_S", 0);
const EVENTS_PER_SALE = Math.max(1, int("SOAK_EVENTS_PER_SALE", 4));
// One VU per device: a device's hash chain is sequential, and a VU runs one iteration at a time.
const DEVICES = Math.max(1, int("SOAK_DEVICES", 300));
const P95_MS = int("SOAK_P95_MS", 1000); // placeholder budget for the sale POST, to confirm against performance.md

const salesPerS = (eventsPerS) => Math.max(1, Math.ceil(eventsPerS / EVENTS_PER_SALE));

// Rate segments over the run: sustained, with a burst of BURST_LEN_S at BURST_OFFSET_S of every BURST_EVERY_S.
function segments() {
  const cuts = new Set([0, DURATION_S]);
  for (let start = 0; start < DURATION_S; start += BURST_EVERY_S) {
    cuts.add(start + BURST_OFFSET_S);
    cuts.add(start + BURST_OFFSET_S + BURST_LEN_S);
  }
  const points = [...cuts].filter((t) => t >= 0 && t <= DURATION_S).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const start = points[i];
    const end = points[i + 1];
    if (end <= start) continue;
    const inBurst =
      start >= BURST_OFFSET_S && (start - BURST_OFFSET_S) % BURST_EVERY_S < BURST_LEN_S;
    out.push({
      seconds: end - start,
      rate: salesPerS(inBurst ? BURST_EVENTS_PER_S : SUSTAINED_EVENTS_PER_S),
    });
  }
  return out;
}

// ramping-arrival-rate ramps linearly to each stage's target. A 1 s ramp before each segment makes it a step.
function stages() {
  const out = [];
  for (const seg of segments()) {
    if (seg.seconds > 1) out.push({ duration: "1s", target: seg.rate });
    out.push({ duration: `${seg.seconds > 1 ? seg.seconds - 1 : seg.seconds}s`, target: seg.rate });
  }
  return out;
}

export const options = {
  scenarios: {
    soak: {
      executor: "ramping-arrival-rate",
      startRate: salesPerS(SUSTAINED_EVENTS_PER_S),
      timeUnit: "1s",
      preAllocatedVUs: DEVICES,
      maxVUs: DEVICES,
      stages: stages(),
      exec: "sale",
      gracefulStop: "60s",
    },
  },
  thresholds: {
    dropped_iterations: ["count==0"], // the generator could not hold the rate: the run does not prove the target
    "http_req_failed{name:sync_commands}": ["rate<0.001"],
    [`http_req_duration{name:sync_commands}`]: [`p(95)<${P95_MS}`],
  },
  summaryTrendStats: ["avg", "min", "med", "p(95)", "p(99)", "max"],
};

// Per VU. False until the API acknowledged the last command; also false on a fresh k6 run.
let acked = false;

export function sale() {
  const payload = JSON.stringify({ vu: __VU, iter: __ITER, acked });
  acked = false;
  const signed = http.post(`${SIGN_URL}/sign`, payload, {
    headers: { "content-type": "application/json" },
    tags: { name: "sign" },
  });
  if (!check(signed, { "signer answered 200": (r) => r.status === 200 })) return;
  const req = signed.json();

  const res = http.post(`${BASE_URL}/v1/sync/commands`, req.body, {
    headers: req.headers,
    tags: { name: "sync_commands" },
  });
  // A rejected command is acknowledged too: it used its sequence number.
  acked = res.status === 200 && Boolean(res.json("acks.0.status"));
  check(res, {
    "sync accepted": (r) => r.status === 200,
    // "replayed" is a resent command the server had already applied.
    "command applied": (r) =>
      r.status === 200 && ["applied", "replayed"].includes(r.json("acks.0.status")),
  });
}

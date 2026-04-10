#!/usr/bin/env node
/**
 * 3CX SMS → Front Migration Script
 *
 * Reads 3CX backup DbTables (chat_message, chat_conversation,
 * chat_conversation_member, chat_participant) and imports SMS
 * messages into a Front SMS inbox via the Import Message API.
 *
 * Usage:
 *   node migrate.mjs --inbox <front_inbox_id> --company-number <+1XXXXXXXXXX> [options]
 *
 * Environment:
 *   FRONT_API_TOKEN    — Front API token (required unless --dry-run)
 *   SLACK_WEBHOOK_URL  — Optional Slack webhook for progress notifications
 */

import { readFileSync } from "fs";
import { parse } from "csv-parse/sync";
import { parseArgs } from "util";

// ── CLI args ────────────────────────────────────────────────────────────────
const { values } = parseArgs({
  options: {
    inbox: { type: "string" },
    "company-number": { type: "string" },
    "company-name": { type: "string", default: "Unknown" },
    "front-domain": { type: "string", default: "app" },
    queues: { type: "string", default: "800,803" },
    "dry-run": { type: "boolean", default: false },
    since: { type: "string" },
    until: { type: "string" },
    "db-dir": { type: "string", default: "./DbTables" },
    skip: { type: "string", default: "0" },
  },
});

const INBOX_ID = values.inbox;
const COMPANY_NUMBER = values["company-number"];
const COMPANY_NAME = values["company-name"];
const FRONT_DOMAIN = values["front-domain"];
const QUEUES = new Set(values.queues.split(",").map((q) => q.trim()));
const DRY_RUN = values["dry-run"];
const SINCE = values.since ? new Date(values.since) : null;
const UNTIL = values.until ? new Date(values.until) : null;
const DB_DIR = values["db-dir"];
const SKIP = parseInt(values.skip, 10);
const FRONT_TOKEN = process.env.FRONT_API_TOKEN;

if (!INBOX_ID || !COMPANY_NUMBER) {
  console.error(
    "Usage: node migrate.mjs --inbox <front_inbox_id> --company-number <+1XXXXXXXXXX> [options]\n\n" +
    "Required:\n" +
    "  --inbox             Front inbox ID (e.g. inb_xxxxx)\n" +
    "  --company-number    Your company's SMS phone number (e.g. +16315551234)\n\n" +
    "Options:\n" +
    "  --company-name      Company name for outbound sender display (default: Unknown)\n" +
    "  --front-domain      Front API subdomain (default: app)\n" +
    "  --queues            Comma-separated 3CX queue numbers to include (default: 800,803)\n" +
    "  --dry-run           Preview messages without importing\n" +
    "  --since             Only import messages after this date (e.g. 2024-01-01)\n" +
    "  --until             Only import messages before this date (e.g. 2026-01-01)\n" +
    "  --skip              Skip first N messages for resuming a partial run\n" +
    "  --db-dir            Path to 3CX CSV tables (default: ./DbTables)\n\n" +
    "Environment:\n" +
    "  FRONT_API_TOKEN     Front API token (required unless --dry-run)\n" +
    "  SLACK_WEBHOOK_URL   Optional Slack webhook for progress notifications"
  );
  process.exit(1);
}
if (!FRONT_TOKEN && !DRY_RUN) {
  console.error("Set FRONT_API_TOKEN environment variable (or use --dry-run)");
  process.exit(1);
}

// ── Load CSV tables ─────────────────────────────────────────────────────────
function loadCsv(name) {
  const raw = readFileSync(`${DB_DIR}/${name}`, "utf-8");
  return parse(raw, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_quotes: true, relax_column_count: true });
}

console.log("Loading 3CX database tables...");
const conversations = loadCsv("chat_conversation.csv");
const members = loadCsv("chat_conversation_member.csv");
const messages = loadCsv("chat_message.csv");
const participants = loadCsv("chat_participant.csv");

console.log(`  Conversations: ${conversations.length}`);
console.log(`  Members: ${members.length}`);
console.log(`  Messages: ${messages.length}`);
console.log(`  Participants: ${participants.length}`);

// ── Build lookup maps ───────────────────────────────────────────────────────

// Filter to external SMS conversations on configured queues
const smsConversations = new Map();
for (const c of conversations) {
  if (c.is_external === "t" && QUEUES.has(c.queue_no)) {
    // Extract external phone from party field: "+19132875005@+16317765102.twilio:800"
    // Skip entries where party starts with queue number (e.g. "803:89548@...")
    const match = c.party.match(/^\+(\d{10,})/);
    if (!match) continue;
    const externalPhone = `+${match[1]}`;
    smsConversations.set(c.id, { ...c, externalPhone });
  }
}
console.log(`\nSMS conversations: ${smsConversations.size}`);

// Map member ID → member info (name, phone, whether internal)
const memberMap = new Map();
for (const m of members) {
  const isInternal = m.type === "0"; // type 0 = internal user, type 3 = external
  memberMap.set(m.id, {
    ...m,
    isInternal,
    phone: m.participant_phone || null,
    name: m.participant_name || m.participant_no || "Unknown",
  });
}

// Map message ID → sender member ID (from participants where is_sender=t)
const senderMap = new Map();
for (const p of participants) {
  if (p.is_sender === "t") {
    senderMap.set(p.fkid_message, p.fkid_chat_conversation_member);
  }
}

// ── Build import payloads ───────────────────────────────────────────────────
const importMessages = [];
// System message patterns to filter out
const SYSTEM_MSG_RE = /^Chat was taken by|joined the chat|left the chat|^Chat was transferred/i;

let skippedDate = 0;
let skippedNoConv = 0;
let skippedNoBody = 0;
let skippedSystem = 0;

for (const msg of messages) {
  // Must belong to an SMS conversation
  const conv = smsConversations.get(msg.fkid_chat_conversation);
  if (!conv) { skippedNoConv++; continue; }

  // Must have a message body
  if (!msg.message || msg.message.trim() === "") { skippedNoBody++; continue; }

  // Filter out system messages
  if (SYSTEM_MSG_RE.test(msg.message)) { skippedSystem++; continue; }

  // Date filter
  const msgDate = new Date(msg.time_sent);
  if (SINCE && msgDate < SINCE) { skippedDate++; continue; }
  if (UNTIL && msgDate >= UNTIL) { skippedDate++; continue; }

  // Determine direction from sender
  const senderMemberId = senderMap.get(msg.id_message);
  const senderMember = senderMemberId ? memberMap.get(senderMemberId) : null;
  const isOutbound = senderMember?.isInternal ?? false;

  const externalPhone = conv.externalPhone || "unknown";
  const senderName = senderMember?.name || "Unknown";

  const timestamp = Math.floor(msgDate.getTime() / 1000);

  importMessages.push({
    sender: {
      handle: isOutbound ? COMPANY_NUMBER : externalPhone,
      name: isOutbound ? (senderName || COMPANY_NAME) : externalPhone,
    },
    to: isOutbound ? [externalPhone] : [COMPANY_NUMBER],
    body: msg.message,
    body_format: "markdown",
    external_id: `3cx-sms-${msg.id_message}`,
    created_at: timestamp,
    type: "sms",
    metadata: {
      is_inbound: !isOutbound,
      is_archived: true,
    },
  });
}

// Sort by timestamp for orderly import
importMessages.sort((a, b) => a.created_at - b.created_at);

const dateRange = [
  SINCE ? SINCE.toISOString().slice(0, 10) : "beginning",
  UNTIL ? UNTIL.toISOString().slice(0, 10) : "now",
];
console.log(`\nMessages in date range (${dateRange[0]} to ${dateRange[1]}): ${importMessages.length}`);
console.log(`Skipped — not SMS: ${skippedNoConv}, no body: ${skippedNoBody}, system msgs: ${skippedSystem}, outside date range: ${skippedDate}`);

// ── Dry-run preview ─────────────────────────────────────────────────────────
if (DRY_RUN) {
  console.log("\n=== DRY RUN — first 10 messages ===\n");
  for (const msg of importMessages.slice(0, 10)) {
    const dir = msg.metadata.is_inbound ? "IN " : "OUT";
    const date = new Date(msg.created_at * 1000).toISOString();
    const from = msg.sender.handle;
    const to = msg.to[0];
    console.log(`${dir}  ${date}  ${from} → ${to}`);
    console.log(`     ${msg.body.slice(0, 120)}`);
    console.log();
  }

  // Show conversation stats
  const convCounts = new Map();
  for (const msg of importMessages) {
    const phone = msg.metadata.is_inbound ? msg.sender.handle : msg.to[0];
    convCounts.set(phone, (convCounts.get(phone) || 0) + 1);
  }
  console.log(`=== Top 15 conversations by message count ===`);
  const sorted = [...convCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
  for (const [phone, count] of sorted) {
    console.log(`  ${phone}: ${count} messages`);
  }

  console.log(`\nTotal: ${importMessages.length} messages would be imported.`);
  process.exit(0);
}

// ── Slack notifications ─────────────────────────────────────────────────────
const SLACK_WEBHOOK = process.env.SLACK_WEBHOOK_URL;

async function slackNotify(text) {
  if (!SLACK_WEBHOOK) return;
  try {
    await fetch(SLACK_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (err) {
    console.error(`  Slack notification failed: ${err.message}`);
  }
}

// ── Import to Front ─────────────────────────────────────────────────────────
const API_BASE = `https://${FRONT_DOMAIN}.api.frontapp.com`;
const RATE_LIMIT_DELAY = 650; // ms between requests (~92/min, safely under 100/min limit)
const MAX_CONSECUTIVE_FAILURES = 10;

let imported = 0;
let failed = 0;
let consecutiveFailures = 0;
const errors = []; // collect errors to batch-notify

const toImport = importMessages.slice(SKIP);
if (SKIP > 0) {
  console.log(`\nResuming: skipping first ${SKIP} messages, ${toImport.length} remaining.`);
}

await slackNotify(`🚀 *3CX → Front SMS Migration ${SKIP > 0 ? "resumed" : "started"}*\n• ${toImport.length} messages to import (skipped ${SKIP})\n• Estimated time: ~${Math.ceil(toImport.length * 0.65 / 60)} minutes`);

for (const msg of toImport) {
  try {
    const res = await fetch(`${API_BASE}/inboxes/${INBOX_ID}/imported_messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${FRONT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(msg),
    });

    if (res.ok || res.status === 202) {
      imported++;
      consecutiveFailures = 0;

      if (imported % 500 === 0) {
        const total = imported + SKIP;
        const pct = Math.round((total / importMessages.length) * 100);
        console.log(`  …imported ${total}/${importMessages.length} (${pct}%)`);
        await slackNotify(`📊 Migration progress: ${total}/${importMessages.length} (${pct}%) — ${failed} failures so far`);
      }
    } else {
      const errBody = await res.text();
      const errMsg = `FAIL (${res.status}) on ${msg.external_id}: ${errBody.slice(0, 200)}`;
      console.error(`  ${errMsg}`);
      failed++;
      consecutiveFailures++;
      errors.push(errMsg);

      // Batch-notify errors every 5 failures
      if (errors.length >= 5) {
        await slackNotify(`⚠️ *Migration errors (${failed} total):*\n${errors.map(e => `• ${e}`).join("\n")}`);
        errors.length = 0;
      }

      if (res.status === 429) {
        const retryAfter = parseInt(res.headers.get("retry-after") || "5", 10);
        console.log(`  Rate limited — waiting ${retryAfter}s…`);
        await slackNotify(`⏳ Rate limited — pausing ${retryAfter}s`);
        await sleep(retryAfter * 1000);
      }

      // Stop if too many consecutive failures (systemic issue)
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        const stopMsg = `🛑 *Migration stopped* — ${MAX_CONSECUTIVE_FAILURES} consecutive failures. Likely a systemic issue (bad auth, wrong inbox ID, etc).\n• Imported: ${imported}\n• Failed: ${failed}\n• Stopped at message: ${msg.external_id}`;
        console.error(stopMsg);
        await slackNotify(stopMsg);
        process.exit(1);
      }
    }
  } catch (err) {
    const errMsg = `ERROR: ${err.message} — ${msg.external_id}`;
    console.error(`  ${errMsg}`);
    failed++;
    consecutiveFailures++;
    errors.push(errMsg);

    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      await slackNotify(`🛑 *Migration stopped* — ${MAX_CONSECUTIVE_FAILURES} consecutive failures.\n• Imported: ${imported}\n• Failed: ${failed}\n• Last error: ${err.message}`);
      process.exit(1);
    }
  }

  await sleep(RATE_LIMIT_DELAY);
}

// Flush any remaining errors
if (errors.length > 0) {
  await slackNotify(`⚠️ *Migration errors (${failed} total):*\n${errors.map(e => `• ${e}`).join("\n")}`);
}

// Final summary
const summary = `✅ *3CX → Front SMS Migration complete*\n• Imported: ${imported}\n• Failed: ${failed}\n• Total: ${importMessages.length}`;
console.log(`\n${summary}`);
await slackNotify(summary);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

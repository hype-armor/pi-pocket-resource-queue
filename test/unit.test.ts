import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import createExtension from "../resource-queue.ts";
import { createResumeGate } from "../resource-queue/lib/resume-gate.ts";
import { createProcessSampler } from "../resource-queue/lib/processes.ts";
import setupBrowser from "../resource-queue/index.js";

const off = {
  minFreeMemoryPercent: 0,
  maxLoadPerCpu: 0,
  maxIoWaitPercent: 0,
  minFreeDiskPercent: 0,
  pollSeconds: 5,
};

async function fixture(t: any) {
  const dir = await mkdtemp(join(tmpdir(), "resource-queue-unit-"));
  const disposers: (() => void)[] = [];
  const commands: Record<string, any> = {};
  const notices: any[] = [];
  const docs = new Map<string, any>();
  const values = { ...off };
  let status: any;
  let time = 0;
  const gate = createResumeGate(() => time, dir);
  const startCalls: any[] = [];
  const host = {
    dataDir: dir,
    notice: (...args: any[]) => notices.push(args),
    linkedSessions: {
      start: async (...args: any[]) => {
        startCalls.push(args);
        return { session: 88, address: "linked-88" };
      },
    },
  };
  const web = {
    command: (name: string, spec: any) => (commands[name] = spec),
    settings() {},
    setting: (name: string) => values[name as keyof typeof values],
    route: (_method: string, _path: string, handler: any) => (status = handler),
    client() {},
    send() {},
    onDispose: (fn: () => void) => disposers.push(fn),
  };
  const extension = createExtension(host as any, web as any);
  const doc = async (token: any, conversationId?: number) => {
    const key = `${token.definition.kind}:${conversationId ?? "global"}`;
    if (!docs.has(key)) docs.set(key, token.definition.initial());
    return docs.get(key);
  };
  const tx = { doc, createTask: async () => 42 };
  const context = { abortSignal: new AbortController().signal };
  const api = {
    conversationId: 1,
    taskId: 10,
    callId: "call-1",
    commit: async (fn: any) => fn(tx),
  };
  const commandContext = (id = 1) => ({
    conversationId: id,
    context,
    commit: async (fn: any) => fn(tx),
    snapshot: (token: any, cid: number) => doc(token, cid),
  });
  const states: any[] = [];
  const runtime = {
    signal: context.abortSignal,
    now: () => time,
    snapshot: (token: any, cid: number) => doc(token, cid),
    commit: async (fn: any) => {
      const result = await fn(tx);
      if (result) states.push(result);
    },
    sleepUntil: async (until: number, checkpoint: any) =>
      states.push({ status: "sleeping", until, checkpoint }),
  };
  t.after(async () => {
    disposers.forEach((fn) => fn());
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(dir, { recursive: true, force: true });
  });
  return {
    extension,
    commands,
    docs,
    status: () => status(),
    values,
    notices,
    gate,
    setTime: (value: number) => (time = value),
    startCalls,
    api,
    context,
    commandContext,
    runtime,
    states,
    dispose: () => disposers.forEach((fn) => fn()),
  };
}

test("gate spaces concurrent admissions and checks capacity", () => {
  let now = 0;
  const gate = createResumeGate(() => now);
  assert.equal(gate.acquire(true), false);
  now = 15_000;
  assert.equal(gate.acquire(false), false);
  assert.equal(gate.acquire(true), true);
  assert.equal(gate.acquire(true), false);
  now = 29_999;
  assert.equal(gate.acquire(true), false);
  now = 30_000;
  assert.equal(gate.acquire(true), true);
});

test("resume spacing can change during startup and recovery", () => {
  let now = 0;
  const gate = createResumeGate(() => now);
  gate.configure(3000);
  now = 2999;
  assert.equal(gate.acquire(true), false);
  now = 3000;
  assert.equal(gate.acquire(true), true);
  gate.configure(10000);
  now = 12000;
  assert.equal(gate.acquire(true), false);
  assert.equal(gate.remainingMs(), 1000);
  gate.configure(1000);
  assert.equal(gate.acquire(true), true);
  now = 12999;
  assert.equal(gate.acquire(true), false);
  now = 13000;
  assert.equal(gate.acquire(true), true);
  for (const value of [0, -1000, NaN, Infinity, 601000])
    assert.throws(() => gate.configure(value));
});

test("overlapping reload generations share their reservation", () => {
  let now = 0;
  const oldGate = createResumeGate(() => now, "reload-test");
  now = 10_000;
  const newGate = createResumeGate(() => now, "reload-test");
  assert.equal(oldGate, newGate);
  now = 15_000;
  assert.equal(oldGate.acquire(true), true);
  now = 20_000;
  assert.equal(newGate.acquire(true), false);
  now = 30_000;
  assert.equal(newGate.acquire(true), true);
  assert.equal(
    createResumeGate(() => 0).acquire(true),
    false,
    "fresh process model starts with full cooldown",
  );
});

test("held calls show counts, cancel cleanly, and stop on disposal", async (t) => {
  const memory = t.mock.method(os, "freemem", () => 0);
  syncBuiltinESMExports();
  t.after(() => {
    memory.mock.restore();
    syncBuiltinESMExports();
  });
  const f = await fixture(t);
  f.values.minFreeMemoryPercent = 95;
  const before = f.extension.hooks![0].handlers.beforeTool!;
  const ctl = new AbortController();
  const held = before(
    { name: "read", arguments: {} } as any,
    { conversationId: 1 } as any,
    { abortSignal: ctl.signal } as any,
  );
  assert.equal(f.status().waiting[0].count, 1);
  ctl.abort(new Error("stopped"));
  await assert.rejects(held as Promise<any>, /stopped/);
  assert.equal(f.status().waiting.length, 0);
  const other = before(
    { name: "read", arguments: {} } as any,
    { conversationId: 2 } as any,
    f.context as any,
  );
  f.dispose();
  await assert.rejects(other as Promise<any>, /reloaded/);
  assert.equal(f.status().waiting.length, 0);
  await before(
    { name: "resource_queue_start", arguments: {} } as any,
    {} as any,
    f.context as any,
  );
});

test("healthy follow-up calls do not join or extend recovery", async (t) => {
  const memory = t.mock.method(os, "freemem", () => 0);
  syncBuiltinESMExports();
  t.after(() => {
    memory.mock.restore();
    syncBuiltinESMExports();
  });
  const f = await fixture(t);
  const before = f.extension.hooks![0].handlers.beforeTool!;
  // Even an active startup clock is not a reason to hold healthy work.
  assert.ok(f.gate.remainingMs() > 0);
  await before(
    { name: "read", arguments: {} } as any,
    { conversationId: 1 } as any,
    f.context as any,
  );
  assert.equal(f.notices.length, 0);
  f.values.minFreeMemoryPercent = 95;
  const ctl = new AbortController();
  const held = before(
    { name: "read", arguments: {} } as any,
    { conversationId: 1 } as any,
    { abortSignal: ctl.signal } as any,
  );
  assert.equal(f.status().waiting.length, 1);
  f.values.minFreeMemoryPercent = 0;
  for (let i = 0; i < 3; i++)
    await before(
      { name: "read", arguments: {} } as any,
      { conversationId: 2 } as any,
      f.context as any,
    );
  assert.equal(
    f.status().waiting.length,
    1,
    "Healthy calls must not join the old waiting call",
  );
  ctl.abort(new Error("stopped"));
  await assert.rejects(held as Promise<any>, /stopped/);
});

test("unknown I/O and disk readings do not exceed thresholds", async (t) => {
  const f = await fixture(t);
  f.values.maxIoWaitPercent = 15;
  f.values.minFreeDiskPercent = 10;
  const reading = f.status();
  assert.equal(reading.ioWaitPercent, null);
  assert.equal(reading.checks.find((check: any) => check.id === "io").ok, true);
  assert.equal(
    reading.checks.find((check: any) => check.id === "disk").ok,
    true,
  );
  assert.equal(reading.ready, true);
});

test("enqueue is idempotent and cancellation is scoped to its conversation", async (t) => {
  const f = await fixture(t);
  const tool = f.extension.tools![0];
  await tool.execute(
    { message: "work", title: "Example" },
    f.api as any,
    f.context as any,
  );
  await tool.execute(
    { message: "work", title: "Example" },
    f.api as any,
    f.context as any,
  );
  const status = await f.commands["resource-queue-status"].handler(
    "",
    f.commandContext(),
  );
  assert.match(status.output, /42: waiting/);
  const denied = await f.commands["resource-queue-cancel"].handler(
    "42",
    f.commandContext(2),
  );
  assert.match(denied.output, /No such/);
  const cancelled = await f.commands["resource-queue-cancel"].handler(
    "42",
    f.commandContext(),
  );
  assert.match(cancelled.output, /cancelled/);
  const phases = f.extension.tasks![0].definition.phases;
  await phases.start(
    { id: 42, conversationId: 1, input: { message: "work" } } as any,
    f.runtime as any,
    f.context as any,
  );
  assert.equal(f.startCalls.length, 0);
  assert.equal(f.states.at(-1).outcome.status, "aborted");
});

test("queued starts share the gate and record completion", async (t) => {
  const f = await fixture(t);
  await f.extension.tools![0].execute(
    { message: "work" },
    f.api as any,
    f.context as any,
  );
  const phases = f.extension.tasks![0].definition.phases;
  const task = { id: 42, conversationId: 1, input: { message: "work" } };
  await phases.start(task as any, f.runtime as any, f.context as any);
  assert.equal(f.states.at(-1).status, "sleeping");
  f.setTime(15_000);
  await phases.start(task as any, f.runtime as any, f.context as any);
  assert.equal(f.startCalls.length, 1);
  assert.equal(f.gate.acquire(true), false);
  assert.equal(f.states.at(-1).outcome.status, "completed");
  const status = await f.commands["resource-queue-status"].handler(
    "",
    f.commandContext(),
  );
  assert.match(status.output, /completed.*linked-88/);
});

test("rail dot follows ready, paused, and recovery states without a bubble", () => {
  let rail: any;
  let statusEvent: any;
  const styles: string[] = [];
  setupBrowser({
    style: (name: string) => styles.push(name),
    toolCall() {},
    page() {},
    launcher() {},
    rail: (spec: any) => {
      rail = spec;
      return { update: (patch: any) => (rail = { ...rail, ...patch }) };
    },
    api: () => new Promise(() => {}),
    on: (_name: string, handler: any) => (statusEvent = handler),
  });
  assert.ok(styles.includes("rail-status.css"));
  statusEvent({ ready: true, checks: [], waiting: [], resumeDelaySeconds: 0 });
  assert.match(rail.title, /Ready/);
  assert.equal(rail.badge, null);
  statusEvent({
    ready: false,
    checks: [
      { enabled: true, ok: false, reason: "CPU load is above its limit" },
    ],
  });
  assert.match(rail.title, /Paused.*CPU load/);
  statusEvent({ ready: true, checks: [], waiting: [], resumeDelaySeconds: 12 });
  assert.match(
    rail.title,
    /Ready/,
    "An idle recovery clock must not imply paused work",
  );
  statusEvent({
    ready: true,
    checks: [],
    waiting: [{ conversationId: 1, count: 1 }],
    resumeDelaySeconds: 12,
  });
  assert.match(rail.title, /Recovery/);
  assert.equal(rail.badge, null);
});

test("session status shows only problem emojis and hides healthy checks", async () => {
  let initial: any;
  const response = new Promise((resolve) => {
    initial = resolve;
  });
  let event: any;
  let navigate: any;
  let conversationId = 1;
  let active: any;
  let removed = 0;
  setupBrowser({
    style: () => {},
    toolCall: () => {},
    page: () => {},
    menu: () => {},
    launcher: () => {},
    rail: () => ({ update: () => {} }),
    api: () => response,
    on: (_name: string, handler: any) => {
      event = handler;
    },
    onConversation: (handler: any) => {
      navigate = handler;
    },
    conversationId: () => conversationId,
    status: (spec: any) => {
      active = spec;
      return {
        update: (patch: any) => {
          active = { ...active, ...patch };
        },
        remove: () => {
          active = undefined;
          removed++;
        },
      };
    },
  });
  const healthy = {
    ready: true,
    waiting: [],
    checks: [],
    limits: { resumeSpacingSeconds: 15, pollSeconds: 5 },
    resumeDelaySeconds: 12,
  };
  assert.equal(
    active,
    undefined,
    "No loading placeholder must take footer space",
  );
  event(healthy);
  assert.equal(
    active,
    undefined,
    "Healthy checks and an idle clock must stay hidden",
  );
  const icons = { memory: "🧠", load: "🔥", io: "💽", disk: "💾" };
  for (const [id, icon] of Object.entries(icons)) {
    event({
      ...healthy,
      ready: false,
      checks: [
        { id, enabled: true, ok: false, reason: `${id} exceeded its limit` },
        { id: "other", enabled: true, ok: true },
        { id: "disabled", enabled: false, ok: false },
      ],
    });
    assert.equal(active.text, icon);
    assert.equal(active.short, icon);
    assert.match(active.title, new RegExp(`${id} exceeded`));
    assert.equal(active.page, "monitor");
  }
  initial(healthy);
  await response;
  assert.equal(
    active.text,
    "💾",
    "A stale initial response must not clear a newer issue",
  );
  event({
    ...healthy,
    ready: false,
    waiting: [{ conversationId: 1, count: 2 }],
    checks: [
      { id: "memory", enabled: true, ok: false, reason: "low memory" },
      { id: "load", enabled: true, ok: false, reason: "high CPU load" },
    ],
  });
  assert.equal(active.text, "⏸️ 🧠 🔥");
  assert.match(active.title, /2 tool call\(s\) waiting/);
  event({ ...healthy, waiting: [{ conversationId: 1, count: 1 }] });
  assert.equal(active.text, "⏸️ ⏱️");
  assert.match(active.title, /staggered recovery/);
  conversationId = 2;
  navigate();
  assert.equal(
    active,
    undefined,
    "Another session's wait must not appear here",
  );
  conversationId = 1;
  navigate();
  assert.equal(
    active.text,
    "⏸️ ⏱️",
    "Returning to a waiting session must restore its icons",
  );
  event(healthy);
  assert.equal(
    active,
    undefined,
    "Recovery must remove the entire item, not leave a blank button",
  );
  assert.equal(removed, 2);
});

test("live process sampler returns bounded sorted lists", async () => {
  const sample = createProcessSampler();
  const first = await sample();
  if (!first.supported) return;
  assert.equal(first.warming, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await sample();
  assert.equal(second.warming, false);
  for (const key of ["cpu", "memory", "io"] as const) {
    assert.ok(second[key].length <= 3);
    assert.ok(
      second[key].every((row) => Number.isFinite(row.value) && row.value >= 0),
    );
    assert.deepEqual(
      second[key].map((row) => row.value),
      second[key].map((row) => row.value).sort((a, b) => b - a),
    );
  }
});

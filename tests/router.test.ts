import { describe, expect, it, vi } from "vitest";
import type { AgentRunner } from "../src/agent-runner.js";
import type { BridgeConfig } from "../src/config.js";
import { MessageRouter } from "../src/router.js";
import { SessionStore } from "../src/sessions.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bot = "UBOT";

function cfg(): BridgeConfig {
  return {
    slackBotToken: "x",
    slackAppToken: "y",
    cursorApiKey: "k",
    harness: "cursor",
    agentBin: "agent",
    workspace: "/ws",
    memoryDir: "/tmp/missing-ethan-memory",
    sessionDb: join(mkdtempSync(join(tmpdir(), "r-")), "s.db"),
    dmPolicy: "allowlist",
    allowedUserIds: new Set(["U1"]),
    familyUserIds: new Set(),
    channelPolicy: "configured",
    alertChannels: new Set(["C_SYSOPS"]),
    openChannels: new Set(),
    typingReaction: "hourglass_flowing_sand",
    textChunkLimit: 3500,
    streamingMode: "progress",
    draftDelaySeconds: -1, // disable auto-draft in router tests unless opted in
    statusKeepaliveSeconds: 0,
    maxProgressLines: 8,
    maxLineChars: 120,
    progressLabel: "Working",
    toolProgressDetail: "explain",
    progressCommandText: "raw",
    progressCommentary: false,
    sessionTimeoutSeconds: 900,
    botUserId: bot,
    agentModel: "grok-4.7-high-fast",
    agentModelFallbacks: ["latest", "sonnet", "sol"],
  };
}

function mockSlack() {
  const posts: Array<{ channel: string; text: string; thread?: string }> = [];
  const reactions: Array<{ op: string; name: string }> = [];
  return {
    posts,
    reactions,
    client: {
      authBotUserId: bot,
      reactions: {
        add: vi.fn(async (_c: string, _t: string, name: string) => {
          reactions.push({ op: "add", name });
        }),
        remove: vi.fn(async (_c: string, _t: string, name: string) => {
          reactions.push({ op: "remove", name });
        }),
      },
      poster: {
        post: vi.fn(async (channel: string, text: string, threadTs?: string) => {
          posts.push({ channel, text, thread: threadTs });
          return `p${posts.length}.0`;
        }),
        update: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
      },
    },
  };
}

describe("MessageRouter", () => {
  it("full DM turn: reaction → runner → post → clear", async () => {
    const slack = mockSlack();
    const runPrompt = vi.fn(async () => ({
      status: "ok" as const,
      chatId: "chat-1",
      text: "hello from agent",
      exitCode: 0,
      stderr: "",
    }));
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-1"),
      runPrompt,
      stop: vi.fn(() => false),
    };
    const sessions = new SessionStore(cfg().sessionDb);
    const router = new MessageRouter({
      config: cfg(),
      sessions,
      runner,
      slack: slack.client,
    });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hi",
      ts: "1.0",
    });

    expect(runPrompt).toHaveBeenCalled();
    expect(runPrompt.mock.calls[0][0].workspace).toBe("/ws");
    const prompt = runPrompt.mock.calls[0][0].prompt as string;
    expect(prompt.startsWith("[memory]")).toBe(true);
    expect(prompt).toContain("[slack dm thread 1.0 user U1]");
    expect(slack.posts.some((p) => p.text.includes("hello from agent"))).toBe(true);
    expect(slack.posts.some((p) => p.thread === "1.0")).toBe(true);
    expect(slack.reactions.some((r) => r.name === "hourglass_flowing_sand" && r.op === "add")).toBe(
      true,
    );
    expect(slack.reactions.some((r) => r.name === "white_check_mark")).toBe(true);
    sessions.close();
  });

  it("sysops mention replies in thread", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "c2"),
      runPrompt: vi.fn(async () => ({
        status: "ok" as const,
        chatId: "c2",
        text: "ok",
        exitCode: 0,
        stderr: "",
      })),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });

    await router.process({
      channel: "C_SYSOPS",
      user: "U1",
      text: `<@${bot}> fix oauth`,
      ts: "50.0",
    });

    expect(slack.posts.some((p) => p.thread === "50.0")).toBe(true);
    sessions.close();
  });

  it("ignored events never call runner", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(),
      runPrompt: vi.fn(),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    await router.process({
      channel: "C_SYSOPS",
      user: "U1",
      text: "no mention",
      ts: "1",
    });
    expect(runner.runPrompt).not.toHaveBeenCalled();
    sessions.close();
  });

  it("help never spawn agent", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(),
      runPrompt: vi.fn(),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    await router.process({
      channel: "D1",
      user: "U1",
      text: "help",
      ts: "1",
    });
    expect(runner.runPrompt).not.toHaveBeenCalled();
    expect(slack.posts[0]?.text).toMatch(/Cursor Slack bridge/i);
    expect(slack.posts[0]?.text).toContain("`/ws`");
    sessions.close();
  });

  it("ping / stop never spawn agent", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(),
      runPrompt: vi.fn(),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    await router.process({
      channel: "D1",
      user: "U1",
      text: "ping",
      ts: "1",
    });
    expect(runner.runPrompt).not.toHaveBeenCalled();
    expect(slack.posts[0]?.text).toMatch(/Pong/i);
    await router.process({
      channel: "D1",
      user: "U1",
      text: "stop",
      ts: "2",
    });
    expect(runner.runPrompt).not.toHaveBeenCalled();
    sessions.close();
  });

  it("dedupes message + app_mention for the same ts", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "c"),
      runPrompt: vi.fn(async () => ({
        status: "ok" as const,
        chatId: "c",
        text: "once",
        exitCode: 0,
        stderr: "",
      })),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    const ev = {
      channel: "C_SYSOPS",
      user: "U1",
      text: `<@${bot}> explain`,
      ts: "99.1",
    };
    await Promise.all([router.process(ev), router.process(ev)]);
    expect(runner.runPrompt).toHaveBeenCalledTimes(1);
    expect(
      slack.posts.some((p) => p.text.includes("Still working on your last message")),
    ).toBe(false);
    sessions.close();
  });

  it("runs two top-level DMs in parallel (separate threads)", async () => {
    const slack = mockSlack();
    let concurrent = 0;
    let maxConcurrent = 0;
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "c"),
      runPrompt: vi.fn(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent--;
        return { status: "ok" as const, chatId: "c", text: "x", exitCode: 0, stderr: "" };
      }),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    await Promise.all([
      router.process({ channel: "D1", user: "U1", text: "a", ts: "1" }),
      router.process({ channel: "D1", user: "U1", text: "b", ts: "2" }),
    ]);
    expect(maxConcurrent).toBe(2);
    expect(runner.createChat).toHaveBeenCalledTimes(2);
    expect(
      slack.posts.some((p) => p.text.includes("Still working on your last message")),
    ).toBe(false);
    sessions.close();
  });

  it("queues concurrent replies in the same DM thread", async () => {
    const slack = mockSlack();
    let concurrent = 0;
    let maxConcurrent = 0;
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "c"),
      runPrompt: vi.fn(async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 30));
        concurrent--;
        return { status: "ok" as const, chatId: "c", text: "x", exitCode: 0, stderr: "" };
      }),
      stop: vi.fn(() => false),
    };
    const c = cfg();
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });
    const first = router.process({ channel: "D1", user: "U1", text: "a", ts: "1" });
    await new Promise((r) => setTimeout(r, 10));
    const second = router.process({
      channel: "D1",
      user: "U1",
      text: "b",
      ts: "2",
      thread_ts: "1",
    });
    await Promise.all([first, second]);
    expect(maxConcurrent).toBe(1);
    expect(runner.runPrompt).toHaveBeenCalledTimes(2);
    expect(
      slack.posts.some((p) => p.text.includes("Still working on your last message")),
    ).toBe(true);
    sessions.close();
  });

  it("retries with the configured model on primary degradation and notifies Slack", async () => {
    const slack = mockSlack();
    const modelErr = "The requested model is temporarily unavailable";
    const runPrompt = vi
      .fn()
      .mockResolvedValueOnce({
        status: "error" as const,
        chatId: "chat-1",
        text: modelErr,
        exitCode: 1,
        stderr: "",
      })
      .mockResolvedValueOnce({
        status: "ok" as const,
        chatId: "chat-1",
        text: "answer after auto",
        exitCode: 0,
        stderr: "",
      });
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-1"),
      runPrompt,
      stop: vi.fn(() => false),
    };
    const c = cfg();
    c.agentModelFallbacks = ["gpt-5.6-sol-medium"];
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({
      config: c,
      sessions,
      runner,
      slack: slack.client,
    });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hi",
      ts: "1.0",
    });

    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(runPrompt.mock.calls[0][0].model).toBe("grok-4.7-high-fast");
    expect(runPrompt.mock.calls[1][0].model).toBe("gpt-5.6-sol-medium");
    expect(slack.posts.some((p) => p.text.includes("Reply via GPT Sol"))).toBe(true);
    expect(slack.posts.some((p) => p.text.includes("answer after auto"))).toBe(true);
    expect(slack.posts.filter((p) => p.text.includes("Switching to GPT-5.6 Sol")).length).toBe(0);
    sessions.close();
  });

  it("falls back to latest same-options grok when the pinned id is retired", async () => {
    const slack = mockSlack();
    const catalogErr =
      "Cannot use this model: cursor-grok-4.5-high-fast. Available models: auto, cursor-grok-4.6-high-fast, claude-sonnet-5-thinking-high, gpt-5.6-sol-high-fast";
    const runPrompt = vi
      .fn()
      .mockResolvedValueOnce({
        status: "error" as const,
        chatId: "chat-1",
        text: catalogErr,
        exitCode: 1,
        stderr: "",
      })
      .mockResolvedValueOnce({
        status: "ok" as const,
        chatId: "chat-1",
        text: "Tuesday is Flexible Tutoring",
        exitCode: 0,
        stderr: "",
      });
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-1"),
      runPrompt,
      stop: vi.fn(() => false),
    };
    const c = cfg();
    c.agentModel = "cursor-grok-4.5-high-fast";
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({
      config: c,
      sessions,
      runner,
      slack: slack.client,
    });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "check the schedule",
      ts: "1.0",
    });

    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(runPrompt.mock.calls[0][0].model).toBe("cursor-grok-4.5-high-fast");
    expect(runPrompt.mock.calls[1][0].model).toBe("cursor-grok-4.6-high-fast");
    expect(slack.posts.some((p) => p.text.includes("Reply via Grok 4.6"))).toBe(true);
    expect(slack.posts.some((p) => p.text.includes("Tuesday is Flexible Tutoring"))).toBe(true);
    sessions.close();
  });

  it("voice-only DM: ingest transcript + voice-reply instruction", async () => {
    const slack = mockSlack();
    const runPrompt = vi.fn(async () => ({
      status: "ok" as const,
      chatId: "chat-1",
      text: "ok\nVOICE_REPLY: /ws/out.mp3",
      exitCode: 0,
      stderr: "",
    }));
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-1"),
      runPrompt,
      stop: vi.fn(() => false),
    };
    const uploaded: string[] = [];
    slack.client.poster.uploadFile = vi.fn(async (_c: string, filePath: string) => {
      uploaded.push(filePath);
    });
    const sessions = new SessionStore(cfg().sessionDb);
    const ingestFiles = vi.fn(async () => ({
      promptAddon: "[Voice message]: hello there",
      inboundVoice: true,
    }));
    const router = new MessageRouter({
      config: cfg(),
      sessions,
      runner,
      slack: slack.client,
      ingestFiles,
    });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "",
      ts: "9.0",
      files: [{ id: "F1", name: "audio_message.webm", mimetype: "audio/webm" }],
    });

    expect(ingestFiles).toHaveBeenCalledOnce();
    const prompt = runPrompt.mock.calls[0][0].prompt as string;
    expect(prompt).toContain("[Voice message]: hello there");
    expect(prompt).toContain("VOICE_REPLY:");
    expect(slack.posts.some((p) => p.text.includes("VOICE_REPLY"))).toBe(false);
    expect(slack.posts.some((p) => p.text.includes("ok") || p.text.includes("Voice note"))).toBe(
      true,
    );
    expect(uploaded).toEqual(["/ws/out.mp3"]);
    sessions.close();
  });

  it("rejects VOICE_REPLY outside the allowlist", async () => {
    const slack = mockSlack();
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-1"),
      runPrompt: vi.fn(async () => ({
        status: "ok" as const,
        chatId: "chat-1",
        text: "hi\nVOICE_REPLY: /etc/passwd.mp3",
        exitCode: 0,
        stderr: "",
      })),
      stop: vi.fn(() => false),
    };
    slack.client.poster.uploadFile = vi.fn(async () => {
      throw new Error("should not upload");
    });
    const sessions = new SessionStore(cfg().sessionDb);
    const router = new MessageRouter({
      config: cfg(),
      sessions,
      runner,
      slack: slack.client,
    });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hi",
      ts: "3.0",
    });

    expect(slack.client.poster.uploadFile).not.toHaveBeenCalled();
    expect(slack.posts.some((p) => p.text.includes("not allowed"))).toBe(true);
    sessions.close();
  });

  it("strips an approval trailer, DMs the approver, and resumes the same session", async () => {
    const slack = mockSlack();
    const blocks: unknown[] = [];
    slack.client.poster.openDm = vi.fn(async () => "D_CIAN");
    slack.client.poster.postBlocks = vi.fn(async (_channel: string, _text: string, posted: unknown[]) => {
      blocks.push(posted);
      return "900.1";
    });
    const runPrompt = vi.fn(async () => ({
      status: "ok" as const,
      chatId: "chat-approve",
      text: 'Need a wipe.\nAPPROVAL_REQUEST: {"approver":"U0A31JRRAGN","summary":"wipe user ada"}',
      exitCode: 0,
      stderr: "",
    }));
    const runner: AgentRunner = {
      createChat: vi.fn(async () => "chat-approve"),
      runPrompt,
      stop: vi.fn(() => false),
    };
    const c = cfg();
    c.approverUserId = "U0A31JRRAGN";
    const sessions = new SessionStore(c.sessionDb);
    const router = new MessageRouter({ config: c, sessions, runner, slack: slack.client });

    await router.process({
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "wipe ada",
      ts: "4.0",
    });

    expect(slack.posts.some((p) => p.text.includes("APPROVAL_REQUEST"))).toBe(false);
    expect(slack.posts.some((p) => p.text.includes("Need a wipe."))).toBe(true);
    expect(slack.client.poster.openDm).toHaveBeenCalledWith("U0A31JRRAGN");
    const pending = sessions.getPendingApproval(
      ((blocks[0] as Array<{ elements?: Array<{ value?: string }> }>)[1]?.elements?.[0]?.value) || "",
    );
    expect(pending?.status).toBe("pending");
    expect(pending?.originThreadTs).toBe("4.0");

    runPrompt.mockResolvedValueOnce({
      status: "ok" as const,
      chatId: "chat-approve",
      text: "Denied. Stopped.",
      exitCode: 0,
      stderr: "",
    });
    await router.resumeApproval({
      originChannelId: "D1",
      originThreadTs: "4.0",
      approverUserId: "U0A31JRRAGN",
      status: "denied",
      requestId: pending?.id || "",
      summary: "wipe user ada",
    });
    const resumed = runPrompt.mock.calls[1][0];
    expect(resumed.chatId).toBe("chat-approve");
    expect(resumed.prompt).toContain("[approval event]");
    expect(resumed.prompt).toContain("user U0A31JRRAGN");
    expect(resumed.prompt).toContain("status: denied");
    sessions.close();
  });
});

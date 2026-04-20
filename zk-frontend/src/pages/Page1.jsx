import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import {
  Alert,
  Button,
  Card,
  Flex,
  Input,
  InputNumber,
  Progress,
  Slider,
  Spin,
  Tooltip,
  Typography,
  message,
} from "antd";
import { CopyOutlined } from "@ant-design/icons";
import styles from "./Page1.module.less";

const { TextArea } = Input;

/** 兼容 OpenAI 的百炼接口（开发/预览走 Vite 代理避免 CORS） */
function getChatCompletionsUrl() {
  const custom = import.meta.env.VITE_DASHSCOPE_CHAT_URL?.trim();
  if (custom) return custom;
  return "/dashscope-api/compatible-mode/v1/chat/completions";
}

function formatBailianError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  let apiMessage = raw;
  try {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      const msg =
        parsed?.error?.message ?? parsed?.message ?? parsed?.error?.msg;
      if (msg) apiMessage = msg;
    }
  } catch {
    /* 非 JSON */
  }

  if (/429|Throttling|quota|限流|配额|Quota/i.test(apiMessage)) {
    return [
      "调用频率或配额受限：请在大模型服务平台百炼控制台查看用量与限额。",
      apiMessage.length > 200 ? `${apiMessage.slice(0, 200)}…` : apiMessage,
    ].join(" ");
  }

  return apiMessage.length > 400 ? `${apiMessage.slice(0, 400)}…` : apiMessage;
}

/**
 * 模型单次对话「最大上下文」约数（token），与百炼文档可能随版本变化；
 * 优先使用环境变量 VITE_DASHSCOPE_MAX_CONTEXT_TOKENS 覆盖。
 */
function getMaxContextTokens(model) {
  const fromEnv = Number(import.meta.env.VITE_DASHSCOPE_MAX_CONTEXT_TOKENS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return Math.floor(fromEnv);
  }

  const m = model.toLowerCase();
  if (m.includes("qwen-long") || m.includes("longcontext")) {
    return 10_000_000;
  }
  if (m.includes("qwen-max")) {
    return 32_768;
  }
  if (m.includes("qwen3") && m.includes("max")) {
    return 262_144;
  }
  if (
    m.includes("qwen-turbo") ||
    m.includes("qwen-plus") ||
    m.includes("qwen-flash") ||
    m.includes("qwen-vl") ||
    m.startsWith("qwen")
  ) {
    return 131_072;
  }
  return 32_768;
}

/** 无 usage 时按当前气泡文本长度粗估 token（中英文混合，仅供参考） */
function roughTokensFromUiMessages(msgs) {
  let chars = 0;
  for (const item of msgs) {
    if (item?.text) chars += item.text.length;
  }
  if (chars === 0) return 0;
  return Math.ceil(chars * 0.5);
}

/** 兼容不同字段命名 */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const prompt_tokens = raw.prompt_tokens ?? raw.promptTokens;
  const completion_tokens = raw.completion_tokens ?? raw.completionTokens;
  const total_tokens = raw.total_tokens ?? raw.totalTokens;
  if (
    prompt_tokens == null &&
    completion_tokens == null &&
    total_tokens == null
  ) {
    return null;
  }
  return { prompt_tokens, completion_tokens, total_tokens };
}

/**
 * DashScope OpenAI 兼容模式流式输出（SSE）
 * @param {{ apiKey: string; messages: Array<{ role: string; content: string }>; model: string; temperature: number; signal?: AbortSignal }} opts
 */
async function* streamChatCompletions({
  apiKey,
  messages,
  model,
  temperature,
  signal,
}) {
  const url = getChatCompletionsUrl();
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      temperature,
      stream_options: { include_usage: true },
    }),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `HTTP ${res.status}`);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error("响应不支持流式读取");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let lineEnd;
    while ((lineEnd = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 1);

      if (line.endsWith("\r")) line = line.slice(0, -1);
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;

      const data = trimmed.slice(5).trimStart();
      if (data === "[DONE]") continue;

      try {
        const json = JSON.parse(data);
        const delta = json?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length > 0) {
          yield { kind: "delta", text: delta };
        }
        const usage = json?.usage;
        if (
          usage &&
          (usage.prompt_tokens != null ||
            usage.completion_tokens != null ||
            usage.total_tokens != null)
        ) {
          yield { kind: "usage", usage };
        }
      } catch {
        /* 跳过非 JSON 行 */
      }
    }
  }
}

export default function Page1() {
  const apiKey = import.meta.env.VITE_DASHSCOPE_API_KEY?.trim();
  const modelName = import.meta.env.VITE_DASHSCOPE_MODEL?.trim() || "qwen-plus";

  const apiHistoryRef = useRef([]);
  const abortRef = useRef(null);
  const messagesEndRef = useRef(null);

  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  /** 采样温度：越低越稳，越高越有随机性（俗称「脑洞」） */
  const [temperature, setTemperature] = useState(0.8);

  const hasKey = Boolean(apiKey);

  const historyLabel = useMemo(() => `${modelName} · 阿里百炼`, [modelName]);

  /** 最近一次助手回复携带的 usage + 上下文上限，用于展示「记住多长 / 还剩多少」 */
  const contextStats = useMemo(() => {
    const maxTokens = getMaxContextTokens(modelName);
    let latestUsage = null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role === "assistant" && m.usage != null) {
        latestUsage = m.usage;
        break;
      }
    }

    const prompt = latestUsage?.prompt_tokens ?? null;
    const completion = latestUsage?.completion_tokens ?? null;
    const totalFromUsage =
      latestUsage?.total_tokens ??
      (prompt != null && completion != null ? prompt + completion : null);

    const usedApprox =
      typeof totalFromUsage === "number" && Number.isFinite(totalFromUsage)
        ? totalFromUsage
        : roughTokensFromUiMessages(messages);

    const hasApiCount =
      typeof totalFromUsage === "number" &&
      Number.isFinite(totalFromUsage);

    const remainingApprox = Math.max(0, maxTokens - usedApprox);
    const ratio =
      maxTokens > 0 ? Math.min(100, (usedApprox / maxTokens) * 100) : 0;

    return {
      maxTokens,
      hasApiCount,
      prompt,
      completion,
      totalFromUsage,
      usedApprox,
      remainingApprox,
      ratio,
    };
  }, [messages, modelName]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || !apiKey || sending) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setInput("");
    setSending(true);

    apiHistoryRef.current.push({ role: "user", content: text });

    setMessages((prev) => [
      ...prev,
      { role: "user", text },
      {
        role: "assistant",
        text: "",
        usage: undefined,
        model: modelName,
      },
    ]);

    try {
      const stream = streamChatCompletions({
        apiKey,
        messages: apiHistoryRef.current,
        model: modelName,
        temperature,
        signal: controller.signal,
      });

      let assistantFull = "";

      for await (const ev of stream) {
        if (ev.kind === "delta") {
          assistantFull += ev.text;
          setMessages((prev) => {
            const next = [...prev];
            const last = next.length - 1;
            if (last >= 0 && next[last].role === "assistant") {
              next[last] = { ...next[last], text: assistantFull };
            }
            return next;
          });
        } else if (ev.kind === "usage") {
          const usage = normalizeUsage(ev.usage);
          if (usage) {
            setMessages((prev) => {
              const next = [...prev];
              const last = next.length - 1;
              if (last >= 0 && next[last].role === "assistant") {
                next[last] = { ...next[last], usage };
              }
              return next;
            });
          }
        }
      }

      apiHistoryRef.current.push({
        role: "assistant",
        content: assistantFull,
      });
    } catch (e) {
      if (e?.name === "AbortError") return;
      message.error(formatBailianError(e), 10);
      apiHistoryRef.current.pop();
      setMessages((prev) => (prev.length >= 2 ? prev.slice(0, -2) : prev));
    } finally {
      setSending(false);
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [apiKey, input, modelName, sending, temperature]);

  const onKeyDown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const copyAnswer = useCallback(async (text) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      message.success("已复制到剪贴板");
    } catch {
      message.error("复制失败，请检查浏览器权限");
    }
  }, []);

  return (
    <main className={styles.page}>
      {!hasKey && (
        <Alert
          type="warning"
          showIcon
          message="未配置阿里百炼 API Key"
          description="在项目根目录 .env.local 中设置 VITE_DASHSCOPE_API_KEY（勿提交到 Git）。密钥若曾泄露请在百炼控制台重置。纯前端仍会暴露 Key，仅适合本地试用；上线请走服务端代理。"
          style={{ marginBottom: 12 }}
        />
      )}

      <Typography.Title level={4} style={{ marginTop: 0, marginBottom: 4 }}>
        朱凯的AI助手
      </Typography.Title>
      <Typography.Text
        type="secondary"
        style={{ display: "block", marginBottom: 8 }}
      >
        {historyLabel}
      </Typography.Text>

      <Flex vertical gap={4} style={{ marginBottom: 12 }}>
        <Flex align="center" gap={12} wrap="wrap">
          <Typography.Text style={{ width: 80, flexShrink: 0 }}>
            Temperature
          </Typography.Text>
          <Slider
            min={0}
            max={2}
            step={0.05}
            value={temperature}
            onChange={setTemperature}
            tooltip={{ formatter: (v) => `${v ?? 0}` }}
            disabled={!hasKey}
            style={{ flex: "1 1 200px", minWidth: 160 }}
          />
          <InputNumber
            min={0}
            max={2}
            step={0.05}
            value={temperature}
            onChange={(v) => v != null && setTemperature(Number(v))}
            disabled={!hasKey}
            style={{ width: 72 }}
          />
        </Flex>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          控制采样随机性：偏低更保守、偏重事实与一致性；偏高更有发散与创意（脑洞更大）。
        </Typography.Text>
      </Flex>

      <Card
        size="small"
        title="上下文长度（估算）"
        style={{ marginBottom: 12 }}
        styles={{ body: { paddingBottom: 12 } }}
      >
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8, fontSize: 12 }}>
          单次请求「能装下」的对话+回复 token 上限因模型而异，下表为常见默认；与百炼控制台及文档为准。可设置环境变量{" "}
          <Typography.Text code>VITE_DASHSCOPE_MAX_CONTEXT_TOKENS</Typography.Text>{" "}
          覆盖。剩余长度按「最近一次返回的 usage」推算；若无 usage 则按当前页气泡字数粗估。
        </Typography.Paragraph>
        <Flex vertical gap={6}>
          <Typography.Text style={{ fontSize: 13 }}>
            模型记忆上限（约）：{" "}
            <Typography.Text strong>
              {contextStats.maxTokens.toLocaleString()}
            </Typography.Text>{" "}
            tokens（{modelName}）
          </Typography.Text>
          <Progress
            percent={Number(contextStats.ratio.toFixed(1))}
            size="small"
            status={contextStats.ratio >= 92 ? "exception" : "active"}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            本轮累计占用（约）：{" "}
            {contextStats.hasApiCount ? (
              <>
                {contextStats.usedApprox.toLocaleString()} tokens（本轮请求输入+输出合计，来自接口
                usage）
              </>
            ) : (
              <>
                约 {contextStats.usedApprox.toLocaleString()} tokens（按气泡字数粗估；成功返回
                usage 后将切换为接口计数）
              </>
            )}
          </Typography.Text>
          {contextStats.hasApiCount &&
            (contextStats.prompt != null || contextStats.completion != null) && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                拆分为：输入（含历史）约 {contextStats.prompt ?? "—"} tokens · 本轮输出约{" "}
                {contextStats.completion ?? "—"} tokens
              </Typography.Text>
            )}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            剩余约：{contextStats.remainingApprox.toLocaleString()} tokens ·
            长会话时下一轮会再占新 token；真正截断以服务端为准。
          </Typography.Text>
        </Flex>
      </Card>

      <div className={styles.messages}>
        {messages.length === 0 && (
          <Typography.Text type="secondary">
            {hasKey ? "输入消息开始对话。" : "配置密钥后即可使用。"}
          </Typography.Text>
        )}
        {messages.map((m, i) => (
          <div
            key={`${i}-${m.role}`}
            className={`${styles.row} ${
              m.role === "user" ? styles.rowUser : ""
            }`}
          >
            {m.role === "user" ? (
              <div className={`${styles.bubble} ${styles.bubbleUser}`}>
                <Typography.Text>{m.text}</Typography.Text>
              </div>
            ) : (
              <div className={styles.assistantBlock}>
                <div className={`${styles.bubble} ${styles.bubbleModel}`}>
                  <Typography.Text>
                    {m.text ||
                      (sending &&
                      i === messages.length - 1 &&
                      !m.text ? (
                        <Spin size="small" />
                      ) : (
                        ""
                      ))}
                  </Typography.Text>
                </div>
                {(m.model != null ||
                  m.usage != null ||
                  (Boolean(m.text?.trim()) &&
                    !(sending && i === messages.length - 1))) && (
                  <Flex
                    align="center"
                    gap={6}
                    wrap="wrap"
                    className={styles.metaRow}
                  >
                    {(m.model != null || m.usage != null) && (
                      <Typography.Text
                        type="secondary"
                        className={styles.tokenLine}
                      >
                        {m.model != null && <>模型：{m.model}</>}
                        {m.model != null && m.usage != null && <> · </>}
                        {m.usage != null && (
                          <>
                            Tokens：输入 {m.usage.prompt_tokens ?? "—"} · 输出{" "}
                            {m.usage.completion_tokens ?? "—"} · 合计{" "}
                            {m.usage.total_tokens ?? "—"}
                          </>
                        )}
                      </Typography.Text>
                    )}
                    {Boolean(m.text?.trim()) &&
                      !(sending && i === messages.length - 1) && (
                        <Tooltip title="复制本条回答">
                          <Button
                            type="text"
                            size="small"
                            icon={<CopyOutlined className={styles.copyIcon} />}
                            className={styles.copyIconBtn}
                            aria-label="复制本条回答"
                            onClick={() => void copyAnswer(m.text)}
                          />
                        </Tooltip>
                      )}
                  </Flex>
                )}
              </div>
            )}
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>

      <Flex gap={8} align="flex-end" className={styles.inputRow}>
        <TextArea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={
            hasKey
              ? "输入消息，Enter 发送，Shift+Enter 换行"
              : "请先配置 API Key"
          }
          autoSize={{ minRows: 2, maxRows: 6 }}
          disabled={!hasKey || sending}
          style={{ flex: 1 }}
        />
        <Button
          type="primary"
          onClick={handleSend}
          loading={sending}
          disabled={!hasKey || sending || !input.trim()}
        >
          发送
        </Button>
      </Flex>
    </main>
  );
}

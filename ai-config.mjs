// Editable starting points. Account-specific model IDs and regional endpoints
// can differ from these presets.
export const providers = [
  { id: "openai", label: "OpenAI", base: "https://api.openai.com/v1", models: ["gpt-4.1-mini", "gpt-4.1"] },
  { id: "deepseek", label: "DeepSeek", base: "https://api.deepseek.com", models: ["deepseek-v4-flash", "deepseek-v4-pro"] },
  { id: "kimi", label: "Kimi", base: "https://api.moonshot.cn/v1", models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"] },
  { id: "glm", label: "GLM", base: "https://open.bigmodel.cn/api/paas/v4", models: ["glm-5.3"] },
  { id: "qwen", label: "通义千问", base: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: ["qwen-plus", "qwen-turbo"] },
  { id: "minimax", label: "MiniMax", base: "https://api.minimax.io/v1", models: ["MiniMax-M3.1-Flash", "MiniMax-M3"] },
  { id: "custom", label: "自定义", base: "", models: [] },
];

export const configKey = "thought-navigator.byok";
const loopback = new Set(["localhost", "127.0.0.1"]);

export function parseBase(value) {
  if (typeof value !== "string" || value.length > 2048 || /[?#]/.test(value)) return;
  let url;
  try { url = new URL(value.trim()); } catch { return; }
  if (url.username || url.password || !(url.protocol === "https:" ||
      (url.protocol === "http:" && loopback.has(url.hostname)))) return;
  const path = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  return {
    base: url.origin + path,
    endpoint: url.origin + path + "/chat/completions",
    originPermission: url.protocol + "//" + url.hostname + "/*",
  };
}

export function supportsThinkingModes(base, model) {
  const url = parseBase(base);
  return Boolean(url && new URL(url.base).hostname === "llmapi.paratera.com" && typeof model === "string" &&
    /(?:^|[/_-])qwen[-_ ]?3\.8[-_ ]+flash(?:$|[-_])/i.test(model.trim()));
}

const messages = {
  not_configured: "请在「AI 模型配置」里填写并保存配置。",
  invalid_base: "请输入不含账号、查询参数或片段的 HTTPS API 地址。本机接口可用 HTTP。",
  missing_key: "请填写此 API 地址对应的 API Key。",
  invalid_model: "请输入服务商提供的 Model ID。",
  missing_permission: "请在 Chrome 允许访问这个 API 域名，再试一次。",
  config_changed: "模型配置已更新，请用新配置重试。",
  storage_error: "无法读取或保存本机模型配置。",
  region_unavailable: "模型服务在当前请求所在地区不可用，请核对服务商的开放范围。",
  authentication: "API Key 无效或缺少该接口权限，请核对密钥及账户。",
  quota: "API 额度不足，请在模型服务商处查看余额及配额。",
  model_not_found: "找不到此模型，或账号没有该模型权限，请核对 Model ID。",
  rate_limit: "请求频率超限，请稍后再试。",
  endpoint_not_found: "找不到模型接口，请核对 API Base URL（例如是否需要 /v1）。",
  network_error: "无法连接模型服务，请检查网络、API 地址及域名权限。",
  timeout: "模型服务处理超时，请重试。",
  timeout_headers: "模型响应超时，尚未收到 HTTP 响应头。",
  timeout_first_token: "模型等待超时，尚未收到有效正文。",
  timeout_reasoning_idle: "已收到模型推理数据，随后停止输出，尚无有效正文。",
  timeout_reasoning_task: "已收到模型推理数据，但在单次请求时限内仍未收到有效正文。",
  timeout_buffered_idle: "已开始接收整批响应，但后续数据超时。",
  timeout_idle: "模型流式输出已中断，请重试。",
  timeout_task: "本次分析达到安全时限。已完成的分段可继续使用。",
  stream_interrupted: "模型流式输出提前结束，请重试。",
  buffered_interrupted: "模型整批响应提前中断，请重试。",
  response_protocol: "模型接口返回的数据不符合 SSE 或 JSON 协议。",
  reasoning_only: "模型响应已结束，收到推理数据但没有可用于整理的正文。",
  response_no_content: "模型响应已结束，但未返回可用于整理的正文。",
  output_limit: "模型输出达到长度上限，本次结果未完整生成。",
  output_stopped: "服务商提前终止了卡片正文。",
  context_limit: "服务商报告模型上下文不足。",
  chunk_limit: "这段内容超出单次分析预算，无法安全拆分。可重新选取较短的采集范围。",
  chunk_count_limit: "内容分段后仍超过本次可处理的总量。请从较近的位置重新采集，或使用「停止采集」分次整理。",
  worker_disconnected: "分析连接已中断，请重试。",
  cancelled: "已取消本次思路整理。",
  provider_error: "模型服务暂不可用，请稍后重试。",
  request_rejected: "模型服务拒绝此次请求，请核对模型与接口是否兼容。",
  thinking_parameter_unsupported: "服务商拒绝了关闭思考参数，请核对 API 地址和模型。",
  input_limit: "当前对话超过可发送长度，已保留上次结果。",
  output_invalid: "模型没有返回有效的卡片 JSON，已保留上次结果。",
  output_json: "模型返回的卡片记录无法解析。",
  output_fields: "模型返回的卡片未通过字段校验。",
  output_incomplete: "模型响应缺少可核对的完成标记。",
  source_invalid: "返回的卡片无法与原文核对，已保留上次结果。",
  coverage_gap: "对话扫描不完整，本次未生成卡片。",
  recovery_base_changed: "原任务的分析基线已变化，请从需要的起点重新更新。",
  changed: "页面、分支或授权选择已变化，本次更新取消。",
  busy: "此标签页正在生成思路，请稍后再试。",
};

export function modelMessage(result) {
  const base = messages[result?.reason] || messages.provider_error;
  const line = result?.reason === "rate_limit" && Number.isFinite(result.retryAfter) ?
    `${base}（约 ${Math.max(1, Math.ceil(result.retryAfter / 1000))} 秒后）` : base;
  return result?.status ? line + "（HTTP " + result.status + "）" : line;
}

const validationRules = {
  json_syntax: "记录的 JSON 语法有误", unfinished_json: "最后一条 JSON 未完整闭合",
  required_text: "缺少必填文字", object_required: "卡片必须为对象", reserved_category: "分类名被占用",
  missing_semantic_content: "缺少可展示的思考要点", card_record_required: "记录类型应为卡片",
  source_required: "缺少原文来源", source_outside_segment: "来源 ID 不属于本段输入",
  source_empty: "所引消息没有可验证的正文", quote_mismatch: "原文中无法核对引用",
  new_evidence_required: "增量操作缺少新增消息作为证据", invalid_update_target: "更新目标无效或重复",
  invalid_operation: "增量操作类型无效", operation_limit_or_conflict: "操作数量超限或与前序操作冲突",
  no_change_conflict: "无变化操作与其他操作冲突", invalid_context_request: "补充原文的请求不合规",
  unavailable_context: "无法核对所请求的历史原文", repeated_context: "补充原文后再次请求补充",
  no_completion_proof: "缺少正常结束证据", missing_operation: "缺少卡片操作或无变化声明",
  resume_no_progress: "续做未补齐已知缺口",
  after_end: "结束标记之后还有数据", array_items: "数组结构与已解析条目不一致",
};

export function analysisFailureMessage(result) {
  const detail = result.diagnostic;
  const message = modelMessage(result).replace("，已保留上次结果", "");
  if (!detail) return message;
  const parts = [];
  if (detail.segment) parts.push(`第 ${detail.segment} 段`);
  if (detail.card) parts.push(`第 ${detail.card} 张`);
  if (detail.field && validationRules[detail.rule]) parts.push(`${detail.field} 字段${validationRules[detail.rule]}`);
  if (detail.truncated && result.reason !== "output_limit") parts.push("输出被截断");
  if (result.reason === "output_stopped" && detail.finishReason) parts.push(`结束原因为 ${detail.finishReason}`);
  if (detail.residualChars && !["json_syntax", "unfinished_json"].includes(detail.rule)) parts.push("仍有未解析的正文");
  return parts.length ? `${parts.join("，")}。${message}` : message;
}

// Approximation for planning and diagnostics. Provider usage takes precedence.
export function estimateTokens(text) {
  let estimate = 0;
  for (const part of text.matchAll(/[A-Za-z]+|\d{1,3}|[\u0000-\u007f]|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|./gsu)) {
    const token = part[0];
    if (/^[A-Za-z]/.test(token)) estimate += Math.max(1, token.length / 4);
    else if (/^\s$/u.test(token)) estimate += 0.3;
    else if (/^[\u0000-\u007f]$/u.test(token)) estimate += 0.7;
    else if (/^\d/.test(token) || /[\p{Script=Latin}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token)) estimate += 1.15;
    else estimate += 2;
  }
  return Math.ceil(estimate);
}

export const estimatePrompt = messages => messages.reduce((total, { content }) => total + estimateTokens(content) + 6, 3);

export function completionParameters(config, maxOutputTokens, stream) {
  if (supportsThinkingModes(config.base, config.model)) return { enable_thinking: false };
  const host = new URL(config.base).hostname;
  const capped = Number.isSafeInteger(maxOutputTokens);
  if (host === "api.deepseek.com" && /^(deepseek-flash|deepseek-v4-flash|deepseek-v4-pro)$/.test(config.model)) {
    return { thinking: { type: "disabled" }, ...(capped ? { max_tokens: maxOutputTokens } : {}),
      ...(stream && capped ? { stream_options: { include_usage: true } } : {}) };
  }
  if (!capped) return {};
  if (host === "api.openai.com") {
    return { max_completion_tokens: maxOutputTokens, ...(stream ? { stream_options: { include_usage: true } } : {}) };
  }
  const supportsMaxTokens = ["api.deepseek.com", "api.moonshot.cn", "open.bigmodel.cn", "dashscope.aliyuncs.com", "api.minimax.io"].includes(host);
  return supportsMaxTokens ? { max_tokens: maxOutputTokens } : {};
}

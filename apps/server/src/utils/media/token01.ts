import type { MediaGenerationRequest } from "@toonflow/tools-scaffold/runtime";
import { getStatus } from "@/utils/ffmpeg";

const model = "MiniMax-H3-30s";
const routes = new Map([["group:minimaxh3-30s-mi", "ratio"], ["group:minimaxh3-30s-ax", "aspect_ratio"]]);
const ratios = new Set(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]);

function invalid(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

// 只处理 H3-30s 纯文生。首尾帧及多模态沿用各线路的素材比例和 adaptive 规则。
export function token01Frame(provider: string, modelId: string, request: MediaGenerationRequest | VideoRequest, resume = false) {
  if (provider !== "token01" || modelId !== model || request.firstFrame || request.lastFrame
    || request.images?.length || request.videos?.length || request.audios?.length) return;
  const route = request.other?.token01Route;
  const field = route === "default" ? "both" : typeof route === "string" ? routes.get(route) : undefined;
  if (!resume && !field) invalid("请核对 H3-30s 线路，仅支持默认、tk01-mi 和 tk01-ax");
  const ratio = request.other?.token01Ratio || request.ratio;
  const resolution = request.other?.token01Resolution || request.resolution;
  if (typeof ratio !== "string" || !ratios.has(ratio) || request.other?.token01AutoImageRatio === true) invalid("请明确选择 H3-30s 文生视频比例");
  if (typeof resolution !== "string" || !/^(480P|768P|1080P|2K|4K)$/i.test(resolution)) invalid("请明确选择 H3-30s 分辨率");
  const tier = resolution.toUpperCase();
  const { duration, generateAudio } = request;
  if (!resume) {
    if (request.ratio && request.ratio !== ratio) invalid("H3-30s 节点画幅与线路比例冲突，请先统一");
    if (request.resolution && request.resolution.toUpperCase() !== tier || tier === "2K" && field !== "ratio" || tier === "4K" && field !== "aspect_ratio") {
      invalid("请核对 H3-30s 线路与分辨率");
    }
    if (!duration || !Number.isInteger(duration) || duration < 4 || duration > (tier === "2K" ? 15 : 30)
      || request.other?.token01AutoDuration === true) invalid("请明确选择 H3-30s 时长");
  }
  return { ratio, resolution: tier, duration, generateAudio, group: route === "default" ? undefined : String(route).slice(6), field };
}

type Frame = NonNullable<ReturnType<typeof token01Frame>>;

// 在插件构建完目录模板后检查实际请求；保留经用户选择的分组、音轨及其他计费参数。
export function token01Submission(frame: Frame, input: Parameters<typeof fetch>[0], init?: RequestInit): RequestInit | undefined {
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method === "GET") return init;
  const url = new URL(input instanceof Request ? input.url : String(input));
  const groups = url.searchParams.getAll("group");
  if (method !== "POST" || url.origin !== "https://www.token01.net" || !["/v1/video/generations", "/v1/videos"].includes(url.pathname)
    || !frame.field || groups.length !== (frame.group ? 1 : 0) || groups[0] !== frame.group || typeof init?.body !== "string") {
    invalid("H3-30s 提交线路与选择不一致，已停止提交");
  }
  const body = JSON.parse(init.body);
  if (body?.model !== model || body.duration !== frame.duration || typeof body.resolution !== "string"
    || body.resolution.toUpperCase() !== frame.resolution) invalid("H3-30s 实发模型、时长或分辨率与选择不一致，已停止提交");
  if (body.fast_mode !== undefined && body.fast_mode !== false || body.context_ir_enabled !== undefined && body.context_ir_enabled !== false) {
    invalid("H3-30s 未授权优先通道或提示词优化，已停止提交");
  }
  if (frame.generateAudio !== undefined) body.generate_audio = frame.generateAudio;
  // 默认模板可能按 AX 构造却由 MI 接单。只发送一次，两个键取自同一个已核对的画幅。
  if (frame.field === "both") {
    body.ratio = frame.ratio;
    body.aspect_ratio = frame.ratio;
  } else {
    delete body[frame.field === "ratio" ? "aspect_ratio" : "ratio"];
    body[frame.field] = frame.ratio;
  }
  return { ...init, body: JSON.stringify(body) };
}

export async function token01Verifier(frame: Frame, signal?: AbortSignal) {
  const { tools: { ffprobe } } = await getStatus();
  if (!ffprobe.path || ffprobe.error) invalid("请先配置 FFprobe 以核对 H3-30s 回片尺寸", 424);
  const executable = ffprobe.path;
  const [x, y] = frame.ratio.split(":").map(Number);
  return async (bytes: Uint8Array) => {
    signal?.throwIfAborted();
    const child = Bun.spawn([executable, "-v", "error", "-protocol_whitelist", "pipe", "-f", "mov",
      "-enable_drefs", "0", "-use_absolute_path", "0", "-select_streams", "V", "-show_entries",
      "stream=width,height,sample_aspect_ratio:stream_side_data=rotation", "-of", "json", "-i", "pipe:0"], {
      stdin: bytes, stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 10000, signal,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
    });
    const [output, code] = await Promise.all([child.stdout.text(), child.exited]);
    signal?.throwIfAborted();
    const streams = code === 0 && output ? JSON.parse(output).streams : undefined;
    if (streams?.length !== 1) invalid("H3-30s 回片无法核实唯一视频流，请核查原单", 422);
    const { width, height, sample_aspect_ratio: pixelRatio, side_data_list: metadata } = streams[0];
    const short = Math.min(width, height);
    const long = Math.max(width, height);
    // H3 的 768P 竖屏为 768×1344。允许编码块对齐，比例与分辨率档位必须同时吻合。
    const sizeMatches = frame.resolution === "2K" ? long >= 1920 && long <= 2048
      : frame.resolution === "4K" ? long >= 3840 && long <= 4096 : Math.abs(short - parseInt(frame.resolution)) <= 16;
    const h3Wide = frame.resolution === "768P" && (frame.ratio === "9:16" || frame.ratio === "16:9");
    if (!sizeMatches || (h3Wide && (short !== 768 || long !== 1344))
      || !Number.isInteger(width) || !Number.isInteger(height) || short <= 0
      || Math.abs(width * y / (height * x) - 1) > 0.02 || pixelRatio && pixelRatio !== "1:1"
      || metadata?.some((item: { rotation?: number }) => item.rotation && item.rotation % 360 !== 0)) {
      invalid(`H3-30s 回片为 ${width}×${height}，与 ${frame.ratio} ${frame.resolution} 不符，请核查原单，勿重复提交`, 422);
    }
  };
}

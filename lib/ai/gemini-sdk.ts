/**
 * Gemini の公式 SDK（@google/genai）を使う経路の共通処理
 *
 * トレンドレポートと changelog の翻訳だけが SDK を使う（要約などの主経路は
 * lib/ai/transport の GeminiTransportImpl が fetch で呼ぶ）。
 * SDK は依存が大きいので、読み込むのはこれらの経路で生成するときだけにする。
 * gemini-config.ts からは import せず、トレンドレポートは要約を作るときに動的 import する
 * （trend-report-generator.ts の loadGeminiModel）。
 */

import {
  FinishReason,
  GoogleGenAI,
  type GenerateContentResponse,
} from '@google/genai';
import { getGeminiBaseUrl } from './gemini-config';

/**
 * SDK のクライアントを作る。
 * - vertexai: false で Gemini API に固定する。未指定だと SDK は環境変数
 *   GOOGLE_GENAI_USE_VERTEXAI・GOOGLE_GENAI_USE_ENTERPRISE を読み、Vertex AI のパスへ切り替える
 * - SDK は既定で公式のエンドポイント（または環境変数 GOOGLE_GEMINI_BASE_URL）を使うので、
 *   base URL を共有設定（GEMINI_BASE_URL）に揃える
 * - httpOptions.retryOptions は渡さない。SDK は渡したときだけ再試行するので、
 *   再試行の有無と回数は呼び出し側だけが決める
 * - API の版は v1beta に固定する。SDK 3 から既定が v1 になり、指定しないと環境変数
 *   GOOGLE_GENAI_API_VERSION か v1 に送る。要約などの主経路（gemini-config.ts の URL）と同じ v1beta にそろえ、
 *   v1 に無いモデルや機能の違いで、経路によって結果が変わらないようにする
 */
export function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    vertexai: false,
    apiVersion: 'v1beta',
    httpOptions: { baseUrl: getGeminiBaseUrl() },
  });
}

export type GeminiTextRequest = {
  model: string;
  prompt: string;
  maxOutputTokens: number;
  temperature: number;
  /** 'application/json' を渡すと JSON で返させる */
  responseMimeType?: string;
  timeoutMs: number;
};

export type GeminiTextResult = {
  text: string;
  /** 最初の候補の終了理由。最後まで出力されたかを呼び出し側が isCompleteFinish で見るため */
  finishReason?: FinishReason;
};

/**
 * 生成が最後まで終わったか。STOP だけを完了とみなす。
 * MAX_TOKENS・CONTINUATION（上限で切れた）や BLOCKLIST・OTHER などで止まった本文は途中までなので、
 * 応答をそのまま保存する経路はこれで確かめる。終了理由が無い応答（付けないプロキシなど）は、
 * 判断できないので完了とみなす（本文の長さや形式の検査に任せる）
 */
export function isCompleteFinish(
  finishReason: FinishReason | undefined
): boolean {
  return finishReason === undefined || finishReason === FinishReason.STOP;
}

/**
 * 1 つのプロンプトを 1 回のリクエストで送り、本文を返す。
 *
 * automaticContinuation を切る。SDK は既定で、応答が CONTINUATION で終わると
 * 継続トークンを付けて送り直し、リクエストの回数とタイムアウトが積み重なる。
 * 旧 SDK と同じく 1 回だけ送り、再試行や修復は呼び出し側が決める
 */
export async function generateGeminiText(
  client: GoogleGenAI,
  request: GeminiTextRequest
): Promise<string> {
  return (await generateGeminiTextResult(client, request)).text;
}

/** generateGeminiText と同じリクエストを送り、本文と終了理由を返す */
export async function generateGeminiTextResult(
  client: GoogleGenAI,
  request: GeminiTextRequest
): Promise<GeminiTextResult> {
  const response = await client.models.generateContent({
    model: request.model,
    contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
    config: {
      maxOutputTokens: request.maxOutputTokens,
      temperature: request.temperature,
      responseMimeType: request.responseMimeType,
      automaticContinuation: false,
      httpOptions: { timeout: request.timeoutMs },
    },
  });
  return {
    text: getGeminiResponseText(response),
    finishReason: response.candidates?.[0]?.finishReason,
  };
}

/**
 * 応答は返ったが、安全性のフィルタなどで止められて本文が無い。
 * 通信の失敗（SDK の ApiError など）と分けて数えられるようにする（lib/ai/gemini-call-tally.ts）。
 * 理由（SAFETY など）は code に持ち、summarizeError が公開されるログにも出す
 */
export class GeminiBlockedResponseError extends Error {
  readonly code?: string;

  constructor(message: string, reason?: string) {
    super(message);
    this.name = 'GeminiBlockedResponseError';
    this.code = reason && /^[A-Z0-9_]{1,32}$/.test(reason) ? reason : undefined;
  }
}

// 旧 SDK（@google/generative-ai）の response.text() が例外にしていた終了理由
const BLOCKED_FINISH_REASONS: ReadonlySet<FinishReason> = new Set([
  FinishReason.RECITATION,
  FinishReason.SAFETY,
  FinishReason.LANGUAGE,
]);

/**
 * 応答の本文を返す。安全フィルタなどで止まった応答は例外にする。
 *
 * SDK の response.text は、止まった応答でも undefined を返すだけで例外にしない。
 * 空の本文として後段へ流すと、検証の失敗として修復のための再生成を重ねてしまうため、
 * 旧 SDK の text() と同じ条件で止める
 */
export function getGeminiResponseText(
  response: GenerateContentResponse
): string {
  const candidate = response.candidates?.[0];
  if (!candidate) {
    if (response.promptFeedback) {
      throw new GeminiBlockedResponseError(
        `Gemini blocked the prompt: ${response.promptFeedback.blockReason ?? 'unknown'}`,
        response.promptFeedback.blockReason
      );
    }
    return '';
  }
  if (
    candidate.finishReason &&
    BLOCKED_FINISH_REASONS.has(candidate.finishReason)
  ) {
    throw new GeminiBlockedResponseError(
      `Gemini stopped the response: ${candidate.finishReason}`,
      candidate.finishReason
    );
  }
  return response.text ?? '';
}

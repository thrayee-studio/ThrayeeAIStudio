import { z } from "zod";
import type { TimedSubtitleSegment } from "./subtitles.js";

export const ttsVoiceIds = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer",
] as const;
export type TtsVoiceId = typeof ttsVoiceIds[number];

export interface AudioTranscription {
  text: string;
  language: string | null;
  segments: TimedSubtitleSegment[];
}

export interface AudioAiProvider {
  transcribe(input: { bytes: Buffer; filename: string; mimeType: string; language?: string }): Promise<AudioTranscription>;
  generateSpeech(input: { text: string; voice: TtsVoiceId; speed: number; style: string }): Promise<Buffer>;
  readonly transcriptionModel: string;
  readonly speechModel: string;
}

const transcriptionResponseSchema = z.object({
  text: z.string().max(100_000),
  language: z.string().max(64).optional(),
  segments: z.array(z.object({
    start: z.number().finite().min(0),
    end: z.number().finite().min(0),
    text: z.string().max(1000),
  })).max(5000).optional(),
});

export class OpenAiAudioProvider implements AudioAiProvider {
  readonly transcriptionModel: string;
  readonly speechModel: string;

  constructor(
    private readonly apiKey: string,
    options: {
      transcriptionModel?: string;
      speechModel?: string;
      fetcher?: typeof fetch;
    } = {},
  ) {
    this.transcriptionModel = options.transcriptionModel ?? "whisper-1";
    this.speechModel = options.speechModel ?? "gpt-4o-mini-tts";
    this.fetcher = options.fetcher ?? fetch;
    if (!apiKey.trim()) throw new Error("OPENAI_API_KEY is required to enable audio AI.");
  }

  private readonly fetcher: typeof fetch;

  async transcribe(input: {
    bytes: Buffer;
    filename: string;
    mimeType: string;
    language?: string;
  }): Promise<AudioTranscription> {
    const body = new FormData();
    body.set("file", new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), input.filename);
    body.set("model", this.transcriptionModel);
    body.set("response_format", "verbose_json");
    body.append("timestamp_granularities[]", "segment");
    if (input.language) body.set("language", input.language);

    const payload = await this.request("https://api.openai.com/v1/audio/transcriptions", body);
    const parsed = transcriptionResponseSchema.safeParse(payload);
    if (!parsed.success) throw new Error("The audio provider returned invalid transcription data.");
    return {
      text: parsed.data.text.trim(),
      language: parsed.data.language ?? null,
      segments: (parsed.data.segments ?? []).map(({ start, end, text }) => ({ start, end, text })),
    };
  }

  async generateSpeech(input: { text: string; voice: TtsVoiceId; speed: number; style: string }): Promise<Buffer> {
    const response = await this.fetcher("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.speechModel,
        voice: input.voice,
        input: input.text,
        speed: input.speed,
        response_format: "mp3",
        ...(input.style ? { instructions: input.style } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    }).catch(() => {
      throw new Error("The speech provider is unavailable. Check the server-side OpenAI configuration.");
    });
    if (!response.ok) throw new Error(await providerError(response, "Speech generation"));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) {
      throw new Error("The speech provider returned an empty or oversized audio file.");
    }
    return bytes;
  }

  private async request(url: string, body: FormData): Promise<unknown> {
    const response = await this.fetcher(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body,
      signal: AbortSignal.timeout(120_000),
    }).catch(() => {
      throw new Error("The transcription provider is unavailable. Check the server-side OpenAI configuration.");
    });
    if (!response.ok) throw new Error(await providerError(response, "Transcription"));
    return response.json().catch(() => {
      throw new Error("The audio provider returned invalid JSON.");
    });
  }
}

export function createAudioAiProviderFromEnv(): AudioAiProvider | undefined {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  return new OpenAiAudioProvider(apiKey, {
    transcriptionModel: process.env.OPENAI_TRANSCRIPTION_MODEL?.trim() || "whisper-1",
    speechModel: process.env.OPENAI_TTS_MODEL?.trim() || "gpt-4o-mini-tts",
  });
}

async function providerError(response: Response, feature: string): Promise<string> {
  const payload = await response.json().catch(() => null) as {
    error?: { message?: unknown };
  } | null;
  const message = typeof payload?.error?.message === "string" ? payload.error.message.slice(0, 300) : "";
  return message || `${feature} provider returned HTTP ${response.status}.`;
}

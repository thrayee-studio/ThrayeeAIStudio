import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAiAudioProvider } from "../server/audio-ai.js";
import { parseSubRip, subtitlesFromSegments } from "../server/subtitles.js";

const mp3 = Buffer.from("fffb9064".repeat(12), "hex");

test("sends transcription and speech requests with server-side credentials and configured models", async () => {
  const calls: Array<{ url: string; authorization: string; body: BodyInit | null | undefined }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      body: init?.body,
    });
    if (String(input).endsWith("/audio/transcriptions")) {
      assert.ok(init?.body instanceof FormData);
      assert.equal(init.body.get("model"), "test-whisper");
      assert.equal(init.body.get("response_format"), "verbose_json");
      assert.equal(init.body.get("timestamp_granularities[]"), "segment");
      return Response.json({
        text: "A garden for every season.",
        language: "en",
        segments: [{ start: 0.25, end: 1.75, text: "A garden for every season." }],
      });
    }
    assert.equal(String(input), "https://api.openai.com/v1/audio/speech");
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      voice: string;
      input: string;
      speed: number;
      response_format: string;
      instructions: string;
    };
    assert.deepEqual(body, {
      model: "test-tts",
      voice: "nova",
      input: "A garden for every season.",
      speed: 1.1,
      response_format: "mp3",
      instructions: "Warm and calm.",
    });
    return new Response(mp3, { headers: { "Content-Type": "audio/mpeg" } });
  };
  const provider = new OpenAiAudioProvider("server-only-test-key", {
    transcriptionModel: "test-whisper",
    speechModel: "test-tts",
    fetcher,
  });

  const transcript = await provider.transcribe({
    bytes: mp3,
    filename: "garden.mp3",
    mimeType: "audio/mpeg",
    language: "en",
  });
  const speech = await provider.generateSpeech({
    text: "A garden for every season.",
    voice: "nova",
    speed: 1.1,
    style: "Warm and calm.",
  });
  assert.equal(transcript.text, "A garden for every season.");
  assert.deepEqual(transcript.segments, [{ start: 0.25, end: 1.75, text: "A garden for every season." }]);
  assert.deepEqual(speech, mp3);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.authorization === "Bearer server-only-test-key"));
  assert.equal(calls[0]?.url, "https://api.openai.com/v1/audio/transcriptions");
});

test("rejects malformed subtitle input and normalizes model-timed segments as editable SubRip", () => {
  assert.deepEqual(parseSubRip("\r\n"), { normalized: "", cues: [] });
  const generated = subtitlesFromSegments([
    { start: 0.125, end: 1.5, text: "  Keep   this   readable. " },
    { start: 2, end: 1, text: "Invalid timing is ignored." },
  ]);
  assert.equal(generated, "1\n00:00:00,125 --> 00:00:01,500\nKeep this readable.");
  assert.throws(() => parseSubRip("1\nnot a time range\nCaption"), /invalid time range/i);
  assert.throws(() => parseSubRip("1\n00:00:02,000 --> 00:00:01,000\nBackwards"), /end after it starts/i);
});

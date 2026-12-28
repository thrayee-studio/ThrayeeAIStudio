import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileTypeFromFile } from "file-type";
import type { VideoPreset } from "../server/types.js";
import { parseSubRip } from "../server/subtitles.js";
import type { VideoWorkerSubmission } from "../server/video-processing.js";

type RenderSubmission = Extract<VideoWorkerSubmission, { type: "render" }>;

export interface VideoRenderer {
  isConfigured(): Promise<boolean>;
  render(
    job: RenderSubmission,
    progress: (value: number, message?: string) => void,
  ): Promise<void>;
}

const dimensions: Record<VideoPreset, [number, number]> = {
  "instagram-reels": [1080, 1920],
  "youtube-shorts": [1080, 1920],
  "youtube-video": [1920, 1080],
  square: [1080, 1080],
};

export class FfmpegRenderer implements VideoRenderer {
  constructor(
    private readonly storagePath: string,
    private readonly ffmpegPath = process.env.FFMPEG_PATH?.trim() || "ffmpeg",
    private readonly ffprobePath = process.env.FFPROBE_PATH?.trim() || "ffprobe",
    private readonly fontPath = process.env.VIDEO_FONT_PATH?.trim() || "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ) {}

  async isConfigured(): Promise<boolean> {
    const [ffmpeg, ffprobe] = await Promise.all([
      runVersionCheck(this.ffmpegPath),
      runVersionCheck(this.ffprobePath),
    ]);
    return ffmpeg && ffprobe;
  }

  async render(job: RenderSubmission, progress: (value: number, message?: string) => void): Promise<void> {
    const root = path.resolve(this.storagePath);
    const outputPath = resolveStorageKey(root, job.outputKey);
    const inputPaths = job.input.clips.map((clip) => resolveStorageKey(root, clip.storageKey));
    const musicPath = job.input.musicStorageKey ? resolveStorageKey(root, job.input.musicStorageKey) : undefined;
    const voiceoverPath = job.input.voiceoverStorageKey ? resolveStorageKey(root, job.input.voiceoverStorageKey) : undefined;
    const logoPath = job.input.logoStorageKey ? resolveStorageKey(root, job.input.logoStorageKey) : undefined;
    const temporarySuffix = randomUUID();
    const durations: number[] = [];
    const sourceHasAudio: boolean[] = [];
    for (let index = 0; index < inputPaths.length; index += 1) {
      const clip = job.input.clips[index];
      if (clip.sourceType === "video") {
        const metadata = await readVideoMetadata(this.ffprobePath, inputPaths[index]);
        sourceHasAudio.push(metadata.hasAudio);
        if (clip.endSeconds > metadata.duration + 0.05) throw new Error(`Clip ${index + 1} trim point exceeds the source duration.`);
        if (metadata.duration > 60 * 60 || metadata.width > 8192 || metadata.height > 8192
          || metadata.width * metadata.height > 33_177_600) {
          throw new Error(`Clip ${index + 1} exceeds the one-hour or 8K worker input limit.`);
        }
      } else {
        const detected = await fileTypeFromFile(inputPaths[index]);
        if (!detected || !["image/jpeg", "image/png", "image/webp"].includes(detected.mime)) {
          throw new Error(`Photo slide ${index + 1} is not a verified JPEG, PNG, or WebP image.`);
        }
        sourceHasAudio.push(false);
        if (clip.startSeconds !== 0) throw new Error("Photo slides must start at zero seconds.");
      }
      const selectedDuration = clip.endSeconds - clip.startSeconds;
      if (job.input.settings.transition === "fade" && selectedDuration < 1) {
        throw new Error("Fade transitions require every selected clip to be at least one second long.");
      }
      durations.push(selectedDuration);
    }
    if (musicPath) await access(musicPath, constants.R_OK);
    if (voiceoverPath) await access(voiceoverPath, constants.R_OK);
    if (logoPath) await access(logoPath, constants.R_OK);
    const textPath = job.input.settings.textOverlay
      ? path.join(os.tmpdir(), `thrayee-video-${job.id}-${temporarySuffix}.txt`)
      : undefined;
    const parsedSubtitles = parseSubRip(job.input.settings.subtitleSrt);
    const subtitlePath = parsedSubtitles.normalized
      ? path.join(os.tmpdir(), `thrayee-video-${job.id}-${temporarySuffix}.srt`)
      : undefined;
    try {
      if (textPath) await writeFile(textPath, job.input.settings.textOverlay, { flag: "wx" });
      if (subtitlePath) await writeFile(subtitlePath, parsedSubtitles.normalized, { flag: "wx" });
      const args = buildFfmpegArgs(job, inputPaths, outputPath, durations, {
        musicPath,
        voiceoverPath,
        logoPath,
        textPath,
        subtitlePath,
        sourceHasAudio,
        fontPath: this.fontPath,
      });
      await runFfmpeg(this.ffmpegPath, args, durations, job.input.settings.transition, progress);
      const outputStat = await stat(outputPath);
      if (!outputStat.isFile() || outputStat.size === 0) throw new Error("FFmpeg completed without a video output.");
      progress(99, "Validating rendered MP4.");
    } catch (error) {
      await unlink(outputPath).catch(() => undefined);
      throw error;
    } finally {
      if (textPath) await unlink(textPath).catch(() => undefined);
      if (subtitlePath) await unlink(subtitlePath).catch(() => undefined);
    }
  }
}

export function buildFfmpegArgs(
  job: RenderSubmission,
  clipPaths: string[],
  outputPath: string,
  durations: number[],
  extras: {
    musicPath?: string;
    voiceoverPath?: string;
    logoPath?: string;
    textPath?: string;
    subtitlePath?: string;
    sourceHasAudio?: boolean[];
    fontPath: string;
  },
): string[] {
  if (clipPaths.length !== job.input.clips.length || durations.length !== clipPaths.length || clipPaths.length === 0) {
    throw new Error("A render needs matching non-empty clips and trim durations.");
  }
  const [width, height] = dimensions[job.input.settings.preset];
  const filters: string[] = [];
  for (let index = 0; index < clipPaths.length; index += 1) {
    const stabilize = job.input.settings.stabilize ? "deshake," : "";
    filters.push(
      `[${index}:v]setpts=PTS-STARTPTS,${stabilize}scale=${width}:${height}:force_original_aspect_ratio=increase,`
      + `crop=${width}:${height},fps=30,setsar=1,`
      + `eq=brightness=${(job.input.settings.exposure * 0.08).toFixed(3)}:`
      + `contrast=${job.input.settings.contrast.toFixed(3)}:saturation=${job.input.settings.saturation.toFixed(3)},`
      + `format=yuv420p[v${index}]`,
    );
  }

  let currentVideo = "v0";
  const fade = job.input.settings.transition === "fade";
  let elapsed = durations[0];
  for (let index = 1; index < clipPaths.length; index += 1) {
    const outputLabel = `xf${index}`;
    if (fade) {
      const offset = Math.max(0, elapsed - 1);
      filters.push(`[${currentVideo}][v${index}]xfade=transition=fade:duration=1:offset=${offset.toFixed(3)}[${outputLabel}]`);
      elapsed += durations[index] - 1;
    } else {
      const output = index === clipPaths.length - 1 ? "joined" : outputLabel;
      filters.push(`[${currentVideo}][v${index}]concat=n=2:v=1:a=0[${output}]`);
    }
    currentVideo = fade ? outputLabel : index === clipPaths.length - 1 ? "joined" : outputLabel;
  }

  let nextLabel = currentVideo;
  if (extras.textPath) {
    const outputLabel = "texted";
    const y = job.input.settings.textPosition === "top"
      ? "h*0.08"
      : job.input.settings.textPosition === "center" ? "(h-text_h)/2" : "h*0.82";
    filters.push(
      `[${nextLabel}]drawtext=fontfile='${escapeFilterValue(extras.fontPath)}':`
      + `textfile='${escapeFilterValue(extras.textPath)}':fontcolor=white:fontsize=h*0.045:`
      + `x=(w-text_w)/2:y=${y}:box=1:boxcolor=black@0.35:boxborderw=18[${outputLabel}]`,
    );
    nextLabel = outputLabel;
  }
  if (extras.subtitlePath) {
    const outputLabel = "captioned";
    filters.push(
      `[${nextLabel}]subtitles=filename='${escapeFilterValue(extras.subtitlePath)}':`
      + "force_style='FontName=DejaVu Sans,FontSize=24,Outline=2,Shadow=1,Alignment=2,MarginV=40'"
      + `[${outputLabel}]`,
    );
    nextLabel = outputLabel;
  }
  let inputCount = clipPaths.length;
  if (extras.logoPath) {
    const logoInput = inputCount;
    inputCount += 1;
    const outputLabel = "branded";
    const positions: Record<typeof job.input.settings.logoPosition, { x: string; y: string }> = {
      "top-left": { x: "32", y: "32" },
      "top-right": { x: "W-w-32", y: "32" },
      "bottom-left": { x: "32", y: "H-h-32" },
      "bottom-right": { x: "W-w-32", y: "H-h-32" },
    };
    const position = positions[job.input.settings.logoPosition];
    filters.push(`[${logoInput}:v]scale=240:-1[logo]`);
    filters.push(`[${nextLabel}][logo]overlay=x=${position.x}:y=${position.y}:eof_action=repeat[${outputLabel}]`);
    nextLabel = outputLabel;
  }
  const outputDuration = durations.reduce((sum, duration) => sum + duration, 0) - (fade ? clipPaths.length - 1 : 0);
  const args = ["-hide_banner", "-nostdin", "-y", "-progress", "pipe:1", "-nostats", "-filter_complex_threads", "2"];
  job.input.clips.forEach((clip, index) => {
    if (clip.sourceType === "image") {
      args.push("-max_pixels", "50000000", "-loop", "1", "-framerate", "30", "-t", String(durations[index]), "-i", clipPaths[index]);
    } else {
      args.push("-ss", String(clip.startSeconds), "-t", String(durations[index]), "-i", clipPaths[index]);
    }
  });
  if (extras.logoPath) args.push("-loop", "1", "-framerate", "30", "-i", extras.logoPath);
  const musicInput = extras.musicPath ? inputCount++ : undefined;
  if (extras.musicPath) args.push("-stream_loop", "-1", "-i", extras.musicPath);
  const voiceoverInput = extras.voiceoverPath ? inputCount++ : undefined;
  if (extras.voiceoverPath) args.push("-i", extras.voiceoverPath);

  const audioLabels: string[] = [];
  const hasSourceAudio = job.input.clips.some((clip, index) =>
    clip.sourceType === "video" && extras.sourceHasAudio?.[index]);
  if (job.input.settings.includeSourceAudio && hasSourceAudio) {
    for (let index = 0; index < clipPaths.length; index += 1) {
      const label = `source${index}`;
      const duration = durations[index].toFixed(3);
      if (job.input.clips[index].sourceType === "video" && extras.sourceHasAudio?.[index]) {
        const noiseFilters = job.input.settings.cleanAudio ? ",highpass=f=80,lowpass=f=12000" : "";
        filters.push(
          `[${index}:a]atrim=duration=${duration},asetpts=PTS-STARTPTS,`
          + `volume=${job.input.settings.sourceAudioVolume.toFixed(2)}${noiseFilters},`
          + `aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[${label}]`,
        );
      } else {
        filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${duration},asetpts=PTS-STARTPTS[${label}]`);
      }
      audioLabels.push(label);
    }
  }
  let sourceLabel: string | undefined;
  if (audioLabels.length === 1) {
    sourceLabel = audioLabels[0];
  } else if (audioLabels.length > 1) {
    let currentAudio = audioLabels[0];
    for (let index = 1; index < audioLabels.length; index += 1) {
      const outputLabel = `sourcejoin${index}`;
      const filter = fade
        ? `acrossfade=d=1:c1=tri:c2=tri`
        : "concat=n=2:v=0:a=1";
      filters.push(`[${currentAudio}][${audioLabels[index]}]${filter}[${outputLabel}]`);
      currentAudio = outputLabel;
    }
    sourceLabel = currentAudio;
  }
  const mixLabels: string[] = [];
  if (sourceLabel) mixLabels.push(sourceLabel);
  if (musicInput !== undefined) {
    filters.push(
      `[${musicInput}:a]atrim=duration=${outputDuration.toFixed(3)},asetpts=PTS-STARTPTS,`
      + `volume=${job.input.settings.musicVolume.toFixed(2)},aresample=48000,`
      + `aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[music]`,
    );
    mixLabels.push("music");
  }
  if (voiceoverInput !== undefined) {
    filters.push(
      `[${voiceoverInput}:a]atrim=duration=${outputDuration.toFixed(3)},asetpts=PTS-STARTPTS,`
      + `volume=${job.input.settings.voiceoverVolume.toFixed(2)},apad=whole_dur=${outputDuration.toFixed(3)},`
      + `aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[voiceover]`,
    );
    mixLabels.push("voiceover");
  }
  if (mixLabels.length) {
    if (mixLabels.length === 1) {
      filters.push(`[${mixLabels[0]}]anull[mixed]`);
    } else {
      filters.push(
        `${mixLabels.map((label) => `[${label}]`).join("")}`
        + `amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=2:normalize=0[mixed]`,
      );
    }
    filters.push(
      `[mixed]atrim=duration=${outputDuration.toFixed(3)},asetpts=PTS-STARTPTS`
      + `${job.input.settings.normalizeAudio ? ",loudnorm=I=-16:TP=-1.5:LRA=11" : ""},alimiter=limit=0.95[aout]`,
    );
  }
  args.push("-filter_complex", filters.join(";"), "-map", `[${nextLabel}]`);
  if (mixLabels.length) args.push("-map", "[aout]", "-c:a", "aac", "-b:a", "192k");
  else args.push("-an");
  args.push(
    "-t", outputDuration.toFixed(3),
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "19",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    "-f", "mp4",
    outputPath,
  );
  return args;
}

async function readVideoMetadata(ffprobePath: string, filePath: string): Promise<{ duration: number; width: number; height: number; hasAudio: boolean }> {
  const { stdout } = await runProcess(ffprobePath, [
    "-v", "error", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", filePath,
  ]);
  const metadata = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  const video = metadata.streams?.find((stream) => stream.codec_type === "video");
  const duration = Number(metadata.format?.duration);
  const width = Number(video?.width);
  const height = Number(video?.height);
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(width) || width <= 0
    || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error("A source clip has no readable duration or video dimensions.");
  }
  return { duration, width, height, hasAudio: metadata.streams?.some((stream) => stream.codec_type === "audio") ?? false };
}

async function runVersionCheck(binary: string): Promise<boolean> {
  try {
    await runProcess(binary, ["-version"], 5_000);
    return true;
  } catch {
    return false;
  }
}

function runFfmpeg(
  binary: string,
  args: string[],
  durations: number[],
  transition: "cut" | "fade",
  onProgress: (value: number, message?: string) => void,
): Promise<void> {
  const totalDuration = durations.reduce((sum, duration) => sum + duration, 0) - (transition === "fade" ? durations.length - 1 : 0);
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      reject(new Error("FFmpeg could not be started. Install it on the separate video worker and check FFMPEG_PATH."));
      return;
    }
    let stdoutBuffer = "";
    let errorTail = "";
    const timeout = setTimeout(() => child.kill("SIGTERM"), 40 * 60 * 1000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const [key, value] = line.split("=", 2);
        if (key === "out_time_us") {
          const progress = Math.min(98, Math.max(1, Math.floor(Number(value) / 1_000_000 / totalDuration * 100)));
          if (Number.isFinite(progress)) onProgress(progress);
        }
      }
    });
    child.stderr.on("data", (chunk: string) => {
      errorTail = `${errorTail}${chunk}`.slice(-3000);
    });
    child.on("error", () => {
      clearTimeout(timeout);
      reject(new Error("FFmpeg could not be started. Install it on the separate video worker and check FFMPEG_PATH."));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        onProgress(98, "FFmpeg render finished.");
        resolve();
      } else {
        reject(new Error(`FFmpeg render failed (exit ${code ?? "unknown"}). ${errorTail.trim().slice(-1200)}`));
      }
    });
  });
}

function runProcess(binary: string, args: string[], timeoutMs = 20_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch {
      reject(new Error(`Unable to start ${path.basename(binary)} on the video worker.`));
      return;
    }
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout = `${stdout}${chunk}`.slice(-10_000); });
    child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-10_000); });
    child.on("error", () => {
      clearTimeout(timeout);
      reject(new Error(`Unable to start ${path.basename(binary)} on the video worker.`));
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(binary)} failed (exit ${code ?? "unknown"}). ${stderr.trim().slice(-500)}`));
    });
  });
}

function resolveStorageKey(root: string, key: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(key) || key === "." || key === "..") throw new Error("Invalid video storage key.");
  return path.join(root, key);
}

function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/,/g, "\\,");
}

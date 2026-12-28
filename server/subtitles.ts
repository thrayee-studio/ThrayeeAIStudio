export interface TimedSubtitleSegment {
  start: number;
  end: number;
  text: string;
}

export interface ParsedSubtitles {
  normalized: string;
  cues: TimedSubtitleSegment[];
}

export function parseSubRip(input: string): ParsedSubtitles {
  const normalizedInput = input.replace(/\r\n?/g, "\n").trim();
  if (!normalizedInput) return { normalized: "", cues: [] };
  if (normalizedInput.length > 24_000) throw new Error("Subtitle text must be at most 24 KB.");

  const blocks = normalizedInput.split(/\n{2,}/);
  if (blocks.length > 500) throw new Error("A render can contain at most 500 subtitle cues.");

  const cues = blocks.map((block, index) => {
    const lines = block.split("\n");
    const timecodeLine = lines[0]?.includes("-->") ? lines[0] : lines[1];
    const textLines = lines[0]?.includes("-->") ? lines.slice(1) : lines.slice(2);
    const match = timecodeLine?.match(
      /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3}) --> (\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/,
    );
    if (!match) throw new Error(`Subtitle cue ${index + 1} has an invalid time range.`);
    const [, sh, sm, ss, sms, eh, em, es, ems] = match;
    const start = timestampMilliseconds(sh, sm, ss, sms);
    const end = timestampMilliseconds(eh, em, es, ems);
    const text = textLines.join("\n").trim();
    if (end <= start) throw new Error(`Subtitle cue ${index + 1} must end after it starts.`);
    if (!text || text.length > 1000) throw new Error(`Subtitle cue ${index + 1} must contain 1 to 1000 characters.`);
    return { start, end, text };
  });

  const normalized = cues.map((cue, index) =>
    `${index + 1}\n${formatTimestamp(cue.start)} --> ${formatTimestamp(cue.end)}\n${cue.text}`,
  ).join("\n\n");
  return { normalized, cues };
}

export function subtitlesFromSegments(segments: TimedSubtitleSegment[]): string {
  const candidates = segments
    .filter((segment) => Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start)
    .map((segment) => ({
      start: Math.max(0, Math.round(segment.start * 1000)),
      end: Math.max(0, Math.round(segment.end * 1000)),
      text: segment.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((segment) => segment.text.length > 0 && segment.text.length <= 1000);
  const blocks: string[] = [];
  let length = 0;
  for (const candidate of candidates) {
    if (blocks.length >= 500) break;
    const block = `${blocks.length + 1}\n${formatTimestamp(candidate.start)} --> ${formatTimestamp(candidate.end)}\n${candidate.text}`;
    const extraLength = block.length + (blocks.length ? 2 : 0);
    if (length + extraLength > 24_000) break;
    blocks.push(block);
    length += extraLength;
  }
  return parseSubRip(blocks.join("\n\n")).normalized;
}

function timestampMilliseconds(hours: string, minutes: string, seconds: string, milliseconds: string): number {
  return (((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000) + Number(milliseconds);
}

function formatTimestamp(milliseconds: number): string {
  const total = Math.max(0, Math.trunc(milliseconds));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const remainder = total % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(remainder).padStart(3, "0")}`;
}

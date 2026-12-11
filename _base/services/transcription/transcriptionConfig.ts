import { MAX_CUSTOM_VOCABULARY_TERMS } from "_base/constants/setting";
import { AudioPluginSettings } from "_base/types/setting";

/** The settings a dedicated transcription request is built from. */
export type TranscriptionOptions = Pick<
  AudioPluginSettings,
  | "transcriptionMode"
  | "speakerDiarization"
  | "wordTimestamps"
  | "customVocabulary"
  | "languageCodes"
>;

const MINUTE_MS = 60 * 1000;

/** What one transcription model accepts, as its documentation states it. */
interface TranscriptionModelLimits {
  /** Whether a custom vocabulary may go with speaker labels or timestamps. */
  vocabularyWithWordInfo: boolean;
  /** Longest audio one request may carry while speakers are labeled. */
  maxDiarizedRequestMs: number;
  /** Longest audio one request may carry otherwise. */
  maxRequestMs: number;
}

/**
 * `gemini-3.5-transcribe` caps a request with labels or timestamps at 30
 * minutes and rejects a vocabulary next to either. `gemini-transcribe-1`
 * takes up to 8 hours and a vocabulary with both, but labels speakers only
 * in recordings of 15 minutes or less.
 */
const MODEL_LIMITS: Record<string, TranscriptionModelLimits> = {
  "gemini-3.5-transcribe": {
    vocabularyWithWordInfo: false,
    maxDiarizedRequestMs: 30 * MINUTE_MS,
    maxRequestMs: 30 * MINUTE_MS,
  },
  "gemini-transcribe-1": {
    vocabularyWithWordInfo: true,
    maxDiarizedRequestMs: 15 * MINUTE_MS,
    maxRequestMs: 8 * 60 * MINUTE_MS,
  },
};

/** An unknown model is held to the strictest rules, those of the oldest. */
function limitsFor(model: string): TranscriptionModelLimits {
  return MODEL_LIMITS[model] ?? MODEL_LIMITS["gemini-3.5-transcribe"];
}

/** Whether the model labels speakers in chunks no longer than 15 minutes. */
export function splitsForSpeakerLabels(model: string): boolean {
  return limitsFor(model).maxDiarizedRequestMs < limitsFor(model).maxRequestMs;
}

/** Whether the model accepts a custom vocabulary with the given options. */
export function allowsCustomVocabulary(
  model: string,
  options: Pick<
    TranscriptionOptions,
    "transcriptionMode" | "speakerDiarization" | "wordTimestamps"
  >
): boolean {
  const smart = options.transcriptionMode === "smart";
  const wordInfo =
    !smart && (options.speakerDiarization || options.wordTimestamps);
  return !wordInfo || limitsFor(model).vocabularyWithWordInfo;
}

/** How a decoded recording is cut before it is transcribed. */
export interface ChunkingPlan {
  /** Audio at least this long is planned into chunks; shorter goes whole. */
  thresholdMs: number;
  /** Longest chunk cut from one speech island. */
  chunkDurationMs: number;
  /**
   * A trailing chunk shorter than this is folded into the one before it.
   * Zero when the chunk length is a hard limit folding would break.
   */
  minTailMs?: number;
}

/**
 * Recordings of 30 minutes or more are always planned, so long silences are
 * skipped on every model. What differs is how far each speech island is cut:
 * `gemini-3.5-transcribe` into 20-minute chunks, `gemini-transcribe-1` not at
 * all — unless it labels speakers, which it only does 15 minutes at a time.
 */
export function chunkingPlanFor(
  model: string,
  options: TranscriptionOptions
): ChunkingPlan {
  const limits = limitsFor(model);
  const speakers = effectiveTranscriptionOptions(
    options,
    model
  ).speakerDiarization;

  if (speakers && limits.maxDiarizedRequestMs < limits.maxRequestMs) {
    return {
      thresholdMs: limits.maxDiarizedRequestMs,
      chunkDurationMs: limits.maxDiarizedRequestMs,
      minTailMs: 0,
    };
  }
  if (limits.maxRequestMs > 30 * MINUTE_MS) {
    return { thresholdMs: 30 * MINUTE_MS, chunkDurationMs: limits.maxRequestMs };
  }
  return { thresholdMs: 30 * MINUTE_MS, chunkDurationMs: 20 * MINUTE_MS };
}

/**
 * The options that actually take effect, after the model's own rules:
 * smart mode cannot label speakers or time words, and on
 * `gemini-3.5-transcribe` a custom vocabulary cannot be combined with
 * either. The settings UI hides what this drops, so a stored value the user
 * cannot see never reaches a request.
 */
export function effectiveTranscriptionOptions(
  options: TranscriptionOptions,
  model: string
): {
  smart: boolean;
  speakerDiarization: boolean;
  wordTimestamps: boolean;
  customVocabulary: string[];
  languageCodes: string[];
} {
  const smart = options.transcriptionMode === "smart";
  const speakerDiarization = !smart && options.speakerDiarization;
  const wordTimestamps = !smart && options.wordTimestamps;

  return {
    smart,
    speakerDiarization,
    wordTimestamps,
    customVocabulary: allowsCustomVocabulary(model, options)
      ? parseList(options.customVocabulary, /\n/).slice(
          0,
          MAX_CUSTOM_VOCABULARY_TERMS
        )
      : [],
    languageCodes: parseList(options.languageCodes, /[,\s]+/),
  };
}

function parseList(value: string, separator: RegExp): string[] {
  const seen = new Set<string>();
  for (const item of value.split(separator)) {
    const trimmed = item.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen];
}

/**
 * The `generation_config` for an Interactions request, or undefined when every
 * option is at the API's default and the field can be left out.
 */
export function buildTranscriptionGenerationConfig(
  options: TranscriptionOptions,
  model: string
): Record<string, unknown> | undefined {
  const effective = effectiveTranscriptionOptions(options, model);
  const config: Record<string, unknown> = {};

  if (effective.languageCodes.length > 0) {
    config.language_codes = effective.languageCodes;
  }
  if (effective.customVocabulary.length > 0) {
    config.custom_vocabulary = effective.customVocabulary;
  }
  if (effective.smart) {
    config.mode = "smart";
  } else if (effective.speakerDiarization || effective.wordTimestamps) {
    config.mode = {
      type: "verbatim",
      ...(effective.speakerDiarization ? { diarization_mode: "speaker" } : {}),
      ...(effective.wordTimestamps
        ? { timestamp_granularities: ["word"] }
        : {}),
    };
  }

  return Object.keys(config).length > 0
    ? { transcription_config: config }
    : undefined;
}

export interface TranscribedWord {
  text: string;
  speaker?: string;
  startMs?: number;
  endMs?: number;
}

/** A pause this long starts a new paragraph when only timestamps are on. */
const PARAGRAPH_PAUSE_MS = 2000;

/** "1.250s" as returned for word offsets, in milliseconds. */
function parseOffset(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Math.round(parseFloat(match[1]) * 1000) : undefined;
}

/** Word annotations out of an Interactions response, in order. */
export function extractTranscribedWords(payload: unknown): TranscribedWord[] {
  const steps = (payload as { steps?: unknown[] } | null)?.steps ?? [];
  const words: TranscribedWord[] = [];

  for (const step of steps as { type?: string; content?: unknown[] }[]) {
    if (step.type !== "model_output") continue;
    for (const part of (step.content ?? []) as {
      annotations?: unknown[];
    }[]) {
      for (const annotation of (part.annotations ?? []) as Record<
        string,
        unknown
      >[]) {
        if (
          annotation.type !== "word_info" ||
          typeof annotation.text !== "string"
        ) {
          continue;
        }
        words.push({
          text: annotation.text,
          speaker:
            typeof annotation.speaker === "string"
              ? annotation.speaker
              : undefined,
          startMs: parseOffset(annotation.start_offset),
          endMs: parseOffset(annotation.end_offset),
        });
      }
    }
  }

  return words;
}

export function formatTimestamp(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

/** "spk_2" as "Speaker 2"; anything else is shown as given. */
function speakerLabel(speaker: string): string {
  const match = speaker.match(/^spk_(\d+)$/);
  return match ? `Speaker ${match[1]}` : speaker;
}

function joinWords(words: TranscribedWord[]): string {
  return words
    .map((w) => w.text)
    .reduce(
      (text, word) =>
        text.length === 0 || /^[.,!?;:…%)\]}]/.test(word)
          ? text + word
          : `${text} ${word}`,
      ""
    );
}

/**
 * Turns word annotations into paragraphs: a new one at every change of
 * speaker, or at a long pause when only timestamps are on. `offsetMs` shifts
 * the times of a chunk cut out of a longer recording back onto its timeline.
 */
export function formatTranscribedWords(
  words: TranscribedWord[],
  options: { speakers: boolean; timestamps: boolean; offsetMs?: number }
): string {
  const offsetMs = options.offsetMs ?? 0;
  const paragraphs: TranscribedWord[][] = [];

  for (const word of words) {
    const current = paragraphs[paragraphs.length - 1];
    const previous = current?.[current.length - 1];
    const speakerChanged =
      options.speakers && previous !== undefined && word.speaker !== previous.speaker;
    const longPause =
      !options.speakers &&
      options.timestamps &&
      previous?.endMs !== undefined &&
      word.startMs !== undefined &&
      word.startMs - previous.endMs >= PARAGRAPH_PAUSE_MS;

    if (!current || speakerChanged || longPause) {
      paragraphs.push([word]);
    } else {
      current.push(word);
    }
  }

  return paragraphs
    .map((paragraph) => {
      const first = paragraph[0];
      const prefixes: string[] = [];
      if (options.timestamps && first.startMs !== undefined) {
        prefixes.push(`[${formatTimestamp(first.startMs + offsetMs)}]`);
      }
      if (options.speakers && first.speaker) {
        prefixes.push(`**${speakerLabel(first.speaker)}:**`);
      }
      const text = joinWords(paragraph);
      return prefixes.length > 0 ? `${prefixes.join(" ")} ${text}` : text;
    })
    .join("\n\n");
}

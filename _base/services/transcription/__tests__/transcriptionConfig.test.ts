import { describe, it, expect } from "vitest";
import {
  TranscriptionOptions,
  allowsCustomVocabulary,
  buildTranscriptionGenerationConfig,
  chunkingPlanFor,
  effectiveTranscriptionOptions,
  splitsForSpeakerLabels,
  extractTranscribedWords,
  formatTimestamp,
  formatTranscribedWords,
} from "../transcriptionConfig";

const defaults: TranscriptionOptions = {
  transcriptionMode: "verbatim",
  speakerDiarization: false,
  wordTimestamps: false,
  customVocabulary: "",
  languageCodes: "",
};

const PREVIOUS = "gemini-3.5-transcribe";
const CURRENT = "gemini-transcribe-1";
const MINUTE = 60 * 1000;

describe("buildTranscriptionGenerationConfig", () => {
  it("leaves the config out when every option is at the API default", () => {
    expect(buildTranscriptionGenerationConfig(defaults, CURRENT)).toBeUndefined();
  });

  it("sends speakers and timestamps under a verbatim mode object", () => {
    expect(
      buildTranscriptionGenerationConfig({
        ...defaults,
        speakerDiarization: true,
        wordTimestamps: true,
      }, CURRENT)
    ).toEqual({
      transcription_config: {
        mode: {
          type: "verbatim",
          diarization_mode: "speaker",
          timestamp_granularities: ["word"],
        },
      },
    });
  });

  it("sends smart mode with vocabulary and language hints", () => {
    expect(
      buildTranscriptionGenerationConfig({
        ...defaults,
        transcriptionMode: "smart",
        customVocabulary: "Obsidian\n\n  Gemini \nObsidian",
        languageCodes: "ko-KR, en-US",
      }, CURRENT)
    ).toEqual({
      transcription_config: {
        language_codes: ["ko-KR", "en-US"],
        custom_vocabulary: ["Obsidian", "Gemini"],
        mode: "smart",
      },
    });
  });
});

describe("effectiveTranscriptionOptions", () => {
  it("drops speakers and timestamps in smart mode", () => {
    const effective = effectiveTranscriptionOptions({
      ...defaults,
      transcriptionMode: "smart",
      speakerDiarization: true,
      wordTimestamps: true,
      customVocabulary: "Obsidian",
    }, PREVIOUS);

    expect(effective.speakerDiarization).toBe(false);
    expect(effective.wordTimestamps).toBe(false);
    // With both dropped, the vocabulary is allowed again.
    expect(effective.customVocabulary).toEqual(["Obsidian"]);
  });

  it("drops the vocabulary with speakers or timestamps on gemini-3.5-transcribe", () => {
    for (const option of ["speakerDiarization", "wordTimestamps"] as const) {
      expect(
        effectiveTranscriptionOptions({
          ...defaults,
          [option]: true,
          customVocabulary: "Obsidian",
        }, PREVIOUS).customVocabulary
      ).toEqual([]);
    }
  });

  it("keeps the vocabulary with speakers and timestamps on gemini-transcribe-1", () => {
    expect(
      effectiveTranscriptionOptions({
        ...defaults,
        speakerDiarization: true,
        wordTimestamps: true,
        customVocabulary: "Obsidian",
      }, CURRENT).customVocabulary
    ).toEqual(["Obsidian"]);
  });

  it("holds an unknown model to the gemini-3.5-transcribe rules", () => {
    expect(
      effectiveTranscriptionOptions({
        ...defaults,
        speakerDiarization: true,
        customVocabulary: "Obsidian",
      }, "retired-transcribe").customVocabulary
    ).toEqual([]);
  });

  it("caps the vocabulary at the API's limit", () => {
    const terms = Array.from({ length: 1005 }, (_, i) => `term${i}`);
    expect(
      effectiveTranscriptionOptions({
        ...defaults,
        customVocabulary: terms.join("\n"),
      }, CURRENT).customVocabulary
    ).toHaveLength(1000);
  });
});

describe("allowsCustomVocabulary", () => {
  it("is blocked only by speakers or timestamps on gemini-3.5-transcribe", () => {
    const labels = { ...defaults, speakerDiarization: true };
    expect(allowsCustomVocabulary(PREVIOUS, labels)).toBe(false);
    expect(allowsCustomVocabulary(PREVIOUS, { ...labels, transcriptionMode: "smart" })).toBe(true);
    expect(allowsCustomVocabulary(PREVIOUS, defaults)).toBe(true);
    expect(allowsCustomVocabulary(CURRENT, labels)).toBe(true);
  });
});

describe("splitsForSpeakerLabels", () => {
  it("is true only for the model that labels 15 minutes at a time", () => {
    expect(splitsForSpeakerLabels(CURRENT)).toBe(true);
    expect(splitsForSpeakerLabels(PREVIOUS)).toBe(false);
  });
});

describe("chunkingPlanFor", () => {
  it("keeps 20-minute chunks past 30 minutes on gemini-3.5-transcribe", () => {
    for (const options of [defaults, { ...defaults, speakerDiarization: true }]) {
      expect(chunkingPlanFor(PREVIOUS, options)).toEqual({
        thresholdMs: 30 * MINUTE,
        chunkDurationMs: 20 * MINUTE,
      });
    }
  });

  it("plans past 30 minutes on gemini-transcribe-1 but sends each island whole", () => {
    expect(chunkingPlanFor(CURRENT, defaults)).toEqual({
      thresholdMs: 30 * MINUTE,
      chunkDurationMs: 8 * 60 * MINUTE,
    });
    // Timestamps alone do not shorten the request on this model
    expect(chunkingPlanFor(CURRENT, { ...defaults, wordTimestamps: true })).toEqual({
      thresholdMs: 30 * MINUTE,
      chunkDurationMs: 8 * 60 * MINUTE,
    });
  });

  it("cuts into hard 15-minute chunks when gemini-transcribe-1 labels speakers", () => {
    expect(
      chunkingPlanFor(CURRENT, { ...defaults, speakerDiarization: true })
    ).toEqual({
      thresholdMs: 15 * MINUTE,
      chunkDurationMs: 15 * MINUTE,
      minTailMs: 0,
    });
  });

  it("ignores speaker labels that smart mode drops", () => {
    expect(
      chunkingPlanFor(CURRENT, {
        ...defaults,
        transcriptionMode: "smart",
        speakerDiarization: true,
      }).chunkDurationMs
    ).toBe(8 * 60 * MINUTE);
  });
});

describe("extractTranscribedWords", () => {
  it("reads word annotations of model output, converting offsets to ms", () => {
    expect(
      extractTranscribedWords({
        steps: [
          {
            type: "model_output",
            content: [
              {
                type: "text",
                text: "Hello world",
                annotations: [
                  {
                    type: "word_info",
                    text: "Hello",
                    speaker: "spk_1",
                    start_offset: "0.100s",
                    end_offset: "0.450s",
                  },
                  { type: "other", text: "skip" },
                  { type: "word_info", text: "world" },
                ],
              },
            ],
          },
        ],
      })
    ).toEqual([
      { text: "Hello", speaker: "spk_1", startMs: 100, endMs: 450 },
      { text: "world", speaker: undefined, startMs: undefined, endMs: undefined },
    ]);
  });

  it("returns nothing for a response without annotations", () => {
    expect(extractTranscribedWords({ steps: [] })).toEqual([]);
    expect(extractTranscribedWords(null)).toEqual([]);
  });
});

describe("formatTimestamp", () => {
  it("shows hours only once the recording reaches them", () => {
    expect(formatTimestamp(65_400)).toBe("01:05");
    expect(formatTimestamp(3_725_000)).toBe("1:02:05");
  });
});

describe("formatTranscribedWords", () => {
  const words = [
    { text: "안녕하세요", speaker: "spk_1", startMs: 0, endMs: 800 },
    { text: "반갑습니다", speaker: "spk_1", startMs: 900, endMs: 1500 },
    { text: "네", speaker: "spk_2", startMs: 1600, endMs: 1800 },
    { text: ".", speaker: "spk_2", startMs: 1800, endMs: 1800 },
    { text: "시작할게요", speaker: "spk_2", startMs: 5000, endMs: 5600 },
  ];

  it("starts a labelled paragraph at each change of speaker", () => {
    expect(
      formatTranscribedWords(words, { speakers: true, timestamps: false })
    ).toBe(
      "**Speaker 1:** 안녕하세요 반갑습니다\n\n**Speaker 2:** 네. 시작할게요"
    );
  });

  it("shifts timestamps by the chunk's place in the recording", () => {
    expect(
      formatTranscribedWords(words, {
        speakers: true,
        timestamps: true,
        offsetMs: 20 * 60 * 1000,
      })
    ).toBe(
      "[20:00] **Speaker 1:** 안녕하세요 반갑습니다\n\n[20:01] **Speaker 2:** 네. 시작할게요"
    );
  });

  it("breaks on long pauses when only timestamps are on", () => {
    expect(
      formatTranscribedWords(words, { speakers: false, timestamps: true })
    ).toBe("[00:00] 안녕하세요 반갑습니다 네.\n\n[00:05] 시작할게요");
  });
});

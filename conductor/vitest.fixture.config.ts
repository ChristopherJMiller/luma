import { defineConfig } from 'vitest/config'

// `make transcript-fixture` only: writes test/fixtures/transcripts/cli-<cli version>.jsonl.
export default defineConfig({
  test: {
    include: ['test/int/transcript.gen.ts'],
    reporters: ['verbose'],
  },
})

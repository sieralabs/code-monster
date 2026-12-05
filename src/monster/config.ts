import { createOpenAI } from '@ai-sdk/openai'

const openaiCompatible = createOpenAI({
  apiKey: process.env.MONSTER_API_KEY ?? '',
  baseURL: process.env.MONSTER_BASE_URL ?? 'https://api.deepseek.com/v1',
})

export const MODELS = {
  fast: openaiCompatible.chat(process.env.MONSTER_MODEL_FAST ?? 'deepseek-flash'),
  reasoning: openaiCompatible.chat(
    process.env.MONSTER_MODEL_REASONING ?? 'deepseek-reasoner'
  ),
  vision: openaiCompatible.chat(process.env.MONSTER_MODEL_VISION ?? 'deepseek-flash'),
}

export const MONSTER_CONFIG = {
  minSeverityToReport: 7,
  minSeverityToAutoFix: 8,
  maxFixRetries: 2,
  uiCheckRoutes: ['/'],
  devServerPort: 3099,
}

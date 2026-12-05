import { generateObject } from 'ai'
import type { z } from 'zod'

const structuredOutputMode = (): 'schema' | 'json-object' => {
  const explicit = process.env.MONSTER_STRUCTURED_OUTPUT?.toLowerCase()
  if (explicit === 'schema' || explicit === 'json-object') return explicit

  const baseUrl = process.env.MONSTER_BASE_URL ?? 'https://api.deepseek.com/v1'
  try {
    return new URL(baseUrl).hostname === 'api.openai.com' ? 'schema' : 'json-object'
  } catch {
    return 'json-object'
  }
}

interface ValidatedObjectOptions<Schema extends z.ZodTypeAny> {
  model: Parameters<typeof generateObject>[0]['model']
  schema: Schema
  schemaName: string
  schemaDescription: string
  prompt?: string
  messages?: unknown
}

/**
 * Generate JSON in the broadest OpenAI-compatible mode and validate it locally.
 * Native json_schema is retained for providers explicitly known/opted in to support it.
 */
export const generateValidatedObject = async <Schema extends z.ZodTypeAny>(
  options: ValidatedObjectOptions<Schema>
): Promise<z.infer<Schema>> => {
  const callGenerateObject = generateObject as unknown as (
    input: Record<string, unknown>
  ) => Promise<{ object: unknown }>
  const input =
    structuredOutputMode() === 'schema'
      ? {
          model: options.model,
          schema: options.schema,
          schemaName: options.schemaName,
          schemaDescription: options.schemaDescription,
          ...(options.messages
            ? { messages: options.messages }
            : { prompt: options.prompt ?? '' }),
        }
      : {
          model: options.model,
          output: 'no-schema',
          ...(options.messages
            ? { messages: options.messages }
            : {
                prompt: `${options.prompt ?? ''}

Return only one valid JSON object matching the logical schema ${options.schemaName}: ${options.schemaDescription}. Do not use markdown or prose.`,
              }),
        }

  const { object } = await callGenerateObject(input)
  return options.schema.parse(object)
}

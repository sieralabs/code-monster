import { generateObject } from 'ai'
import { z } from 'zod'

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
  const jsonSchema = JSON.stringify(z.toJSONSchema(options.schema))
  const jsonInstruction = `Return only one valid JSON object matching the logical schema ${options.schemaName}: ${options.schemaDescription}. JSON schema: ${jsonSchema}. Do not use markdown or prose.`
  const messagesWithInstruction = Array.isArray(options.messages)
    ? [...options.messages, { role: 'user', content: jsonInstruction }]
    : options.messages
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
            ? { messages: messagesWithInstruction }
            : {
                prompt: `${options.prompt ?? ''}

${jsonInstruction}`,
              }),
        }

  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let object: unknown
    try {
      object = (await callGenerateObject(input)).object
    } catch (error) {
      if (
        !(
          error instanceof Error && error.constructor.name === 'NoObjectGeneratedError'
        ) ||
        attempt === 1
      )
        throw error
      lastError = error
      continue
    }

    try {
      return options.schema.parse(object)
    } catch (error) {
      if (attempt === 1) throw error
      lastError = error
    }
  }
  throw lastError
}

import { z } from 'zod'

export const FindingSchema = z.strictObject({
  severity: z.number().int().min(1).max(10),
  file: z.string().min(1),
  line: z.number().int().positive(),
  message: z.string().min(1),
  suggestion: z.string().min(1),
})

export const SpecialistResponseSchema = z.strictObject({
  findings: z.array(FindingSchema),
})

export type Finding = z.infer<typeof FindingSchema>
export type SpecialistResponse = z.infer<typeof SpecialistResponseSchema>

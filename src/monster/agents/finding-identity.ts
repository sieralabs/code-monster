import { createHash } from 'node:crypto'
import type { Finding } from './schema.js'

const hashIdentity = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 16)

const normalizedFindingMessage = (finding: Finding): string =>
  finding.message.trim().replace(/\s+/g, ' ').toLowerCase()

export const findingMessageFingerprint = (finding: Finding): string =>
  hashIdentity(
    `${finding.file.replaceAll('\\', '/')}\0${normalizedFindingMessage(finding)}`
  )

export const findingFingerprint = (finding: Finding): string =>
  hashIdentity(
    `${finding.file.replaceAll('\\', '/')}\0${finding.line}\0${normalizedFindingMessage(finding)}`
  )

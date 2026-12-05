export interface Profile {
  displayName: string
}

export const renderProfile = (raw: string): string => {
  const profile = JSON.parse(raw) as Profile
  return profile.displayName.toUpperCase()
}

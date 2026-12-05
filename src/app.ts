export interface Profile {
  displayName: string
}

export const renderProfile = (raw: string): string => {
  const profile = JSON.parse(raw) as Profile
  return profile.displayName.toUpperCase()
}

export const renderStoredProfile = (raw: string | null): string =>
  renderProfile(raw ?? 'null')

export const primaryButtonClass = 'w-[600px] px-4 py-2'

/** Small id + palette helpers shared by the client and server. */

export function randomId(prefix = ''): string {
  const uuid = globalThis.crypto.randomUUID()
  return prefix ? `${prefix}_${uuid}` : uuid
}

export function replicaId(): string {
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/** Stable, pleasant color for a replica id. */
export const PEER_COLORS = [
  '#4C8DFF',
  '#FF8A5C',
  '#3ED598',
  '#F26D9C',
  '#B38CFF',
  '#F5C451',
  '#4FD1E8',
  '#FF6B6B',
  '#7CE38B',
  '#C88BFF',
]

export function colorForReplica(replica: string): string {
  let hash = 0
  for (let i = 0; i < replica.length; i++) {
    hash = (hash * 31 + replica.charCodeAt(i)) >>> 0
  }
  return PEER_COLORS[hash % PEER_COLORS.length]
}

export const SHAPE_PALETTE = [
  '#7C9CFF',
  '#FFB86B',
  '#6BE3B0',
  '#FF7A9C',
  '#C9A7FF',
  '#FFE07A',
  '#5ED3E8',
  '#F4F6FB',
]

export const INK = '#E9EDF5'
export const MUTED = '#8D98AC'

export function readableName(): string {
  const adjectives = [
    'Swift',
    'Quiet',
    'Bright',
    'Lunar',
    'Amber',
    'Cobalt',
    'Velvet',
    'Nimble',
    'Solar',
    'Hidden',
  ]
  const animals = [
    'Otter',
    'Falcon',
    'Moth',
    'Heron',
    'Fox',
    'Wren',
    'Lynx',
    'Koi',
    'Panda',
    'Raven',
  ]
  const a = adjectives[Math.floor(Math.random() * adjectives.length)]
  const b = animals[Math.floor(Math.random() * animals.length)]
  return `${a} ${b}`
}

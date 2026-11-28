import type { Op, ShapeKind, ShapeProps } from '../shared/types.ts'
import { DEFAULT_PROPS } from '../shared/crdt.ts'
import { keyBetween } from '../shared/order.ts'
import { randomId } from '../shared/ids.ts'

type SeedShape = {
  id: string
  kind: ShapeKind
  props: Partial<ShapeProps>
}

/**
 * A small composition that makes a fresh workspace feel intentional and hints
 * at the controls. Seeded as ordinary create ops so the document is just as
 * replayable/mergeable as user content.
 */
export function buildWelcomeOps(docId: string): Op[] {
  const replica = 'aperture-seed'
  let clock = 0
  let previousZ: string | null = null

  const shapes: SeedShape[] = [
    {
      id: 'seed_title',
      kind: 'text',
      props: {
        x: 80,
        y: 56,
        w: 760,
        h: 84,
        text: 'Aperture',
        fontSize: 68,
        fill: '#E9EDF5',
      },
    },
    {
      id: 'seed_sub',
      kind: 'text',
      props: {
        x: 83,
        y: 148,
        w: 660,
        h: 64,
        text: 'A local-first, multiplayer vector canvas.\nOpen this link in a second tab and draw together.',
        fontSize: 20,
        fill: '#8D98AC',
      },
    },
    {
      id: 'seed_card_blue',
      kind: 'rect',
      props: { x: 82, y: 264, w: 240, h: 164, fill: '#7C9CFF', radius: 20 },
    },
    {
      id: 'seed_card_orange',
      kind: 'ellipse',
      props: { x: 354, y: 264, w: 164, h: 164, fill: '#FFB86B' },
    },
    {
      id: 'seed_card_green',
      kind: 'rect',
      props: { x: 550, y: 286, w: 228, h: 120, fill: '#6BE3B0', radius: 60 },
    },
    {
      id: 'seed_hint',
      kind: 'text',
      props: {
        x: 82,
        y: 470,
        w: 760,
        h: 40,
        text: 'R rectangle   ·   O ellipse   ·   T text   ·   V select   ·   Space to pan',
        fontSize: 16,
        fill: '#6B7688',
      },
    },
  ]

  const ops: Op[] = []
  for (const shape of shapes) {
    clock += 1
    const z = keyBetween(previousZ, null)
    previousZ = z
    ops.push({
      id: randomId('seedop'),
      doc: docId,
      replica,
      clock,
      type: 'create',
      shapeId: shape.id,
      kind: shape.kind,
      props: {
        ...DEFAULT_PROPS,
        ...shape.props,
        z,
        opacity: 1,
        stroke: 'transparent',
        strokeWidth: 0,
      },
    })
  }

  return ops
}

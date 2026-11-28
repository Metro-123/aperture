import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyOp,
  applyOps,
  cloneShape,
  cmpVersion,
  emptyState,
  isNewer,
  liveShapes,
  maxClock,
} from '../shared/crdt.ts'
import { keyBetween, firstKey, keyAfter, keyBefore, compareZ } from '../shared/order.ts'
import type { CreateOp, DocState, Op, ShapeKind, ShapeProps } from '../shared/types.ts'

const DOC = 'doc_test'

function props(overrides: Partial<ShapeProps> = {}): ShapeProps {
  return {
    x: 0,
    y: 0,
    w: 100,
    h: 80,
    fill: '#ffffff',
    stroke: 'transparent',
    strokeWidth: 0,
    radius: 0,
    opacity: 1,
    text: '',
    fontSize: 16,
    z: 'V',
    ...overrides,
  }
}

function create(
  shapeId: string,
  clock: number,
  replica = 'alice',
  overrides: Partial<ShapeProps> = {},
  kind: ShapeKind = 'rect',
): CreateOp {
  return {
    id: `op_${replica}_${clock}_create_${shapeId}`,
    doc: DOC,
    replica,
    clock,
    type: 'create',
    shapeId,
    kind,
    props: props(overrides),
  }
}

function update(
  shapeId: string,
  clock: number,
  patch: Partial<ShapeProps>,
  replica = 'alice',
): Op {
  return {
    id: `op_${replica}_${clock}_update_${shapeId}_${Object.keys(patch).join('_')}`,
    doc: DOC,
    replica,
    clock,
    type: 'update',
    shapeId,
    patch,
  }
}

function remove(shapeId: string, clock: number, replica = 'alice'): Op {
  return {
    id: `op_${replica}_${clock}_delete_${shapeId}`,
    doc: DOC,
    replica,
    clock,
    type: 'delete',
    shapeId,
  }
}

function replay(ops: Op[]): DocState {
  return applyOps(emptyState(), ops)
}

test('versions order by Lamport clock, then replica id', () => {
  assert.equal(cmpVersion(undefined, { c: 1, r: 'a' }), -1)
  assert.equal(cmpVersion({ c: 1, r: 'a' }, { c: 1, r: 'a' }), 0)
  assert.ok(cmpVersion({ c: 1, r: 'a' }, { c: 2, r: 'a' }) < 0)
  assert.ok(cmpVersion({ c: 5, r: 'a' }, { c: 5, r: 'b' }) < 0)
  assert.equal(isNewer({ c: 2, r: 'z' }, { c: 2, r: 'a' }), false)
  assert.equal(isNewer({ c: 1, r: 'a' }, { c: 2, r: 'a' }), true)
})

test('concurrent updates to different properties both survive', () => {
  const base = create('s1', 1)
  const moveX = update('s1', 2, { x: 40 })
  const moveY = update('s1', 2, { y: 90 }, 'bob')

  const forwards = replay([base, moveX, moveY])
  const backwards = replay([base, moveY, moveX])

  assert.equal(forwards.shapes.s1.props.x, 40)
  assert.equal(forwards.shapes.s1.props.y, 90)
  assert.deepEqual(forwards, backwards)
})

test('last writer wins on the same property with a deterministic tie-break', () => {
  const base = create('s1', 1)
  const red = update('s1', 4, { fill: '#ff0000' }, 'alice')
  const blue = update('s1', 4, { fill: '#0000ff' }, 'bob')

  for (const order of [
    [base, red, blue],
    [base, blue, red],
  ]) {
    const state = replay(order)
    // bob > alice, so bob's write wins the identical-clock tie.
    assert.equal(state.shapes.s1.props.fill, '#0000ff')
  }
})

test('a tombstone is not resurrected by a stale update', () => {
  const base = create('s1', 1)
  const stale = update('s1', 2, { x: 999 })
  const deleted = remove('s1', 3)

  for (const order of [
    [base, deleted, stale],
    [base, stale, deleted],
  ]) {
    const state = replay(order)
    assert.equal(liveShapes(state).length, 0)
    assert.ok(state.shapes.s1.deleted)
  }
})

test('a stale delete cannot tombstone a newer restore', () => {
  const base = create('s1', 1)
  const deleted = remove('s1', 3)
  const restored = create('s1', 6, 'alice', { x: 42 })
  const staleDelete = remove('s1', 4, 'bob')

  for (const order of [
    [base, deleted, restored, staleDelete],
    [base, deleted, staleDelete, restored],
    [base, restored, staleDelete, deleted],
  ]) {
    const state = replay(order)
    assert.equal(state.shapes.s1.deleted, undefined)
    assert.equal(state.shapes.s1.props.x, 42)
    assert.equal(liveShapes(state).length, 1)
  }
})

test('a newer create restores a deleted shape (undo)', () => {
  const base = create('s1', 1)
  const deleted = remove('s1', 3)
  const restored = create('s1', 5, 'alice', { x: 12, fill: '#123456' })

  const state = replay([base, deleted, restored])
  assert.equal(state.shapes.s1.deleted, undefined)
  assert.equal(state.shapes.s1.props.x, 12)
  assert.equal(state.shapes.s1.props.fill, '#123456')
  assert.equal(liveShapes(state).length, 1)
})

test('applying the same op twice is a no-op', () => {
  const state = replay([create('s1', 1), update('s1', 2, { x: 10 })])
  const once = applyOp(state, update('s1', 2, { x: 10 }))
  assert.equal(once, state)
})

test('delivery order does not change the final document', () => {
  const ops: Op[] = [
    create('a', 1, 'alice'),
    create('b', 1, 'bob', { z: 'W' }),
    update('a', 2, { x: 30 }),
    update('a', 3, { y: -5 }, 'bob'),
    update('b', 2, { fill: '#abcdef' }, 'bob'),
    remove('a', 4, 'alice'),
    create('a', 6, 'alice', { x: 7 }),
  ]

  const expected = replay(ops)
  // Causal delivery: a shape's create precedes its own updates. The server's
  // append-only log and per-document sequence numbers guarantee this for all
  // real clients. Everything after the creates may arrive in any order.
  const permutations = [
    [ops[0], ops[1], ops[2], ops[3], ops[4], ops[5], ops[6]],
    [ops[1], ops[0], ops[4], ops[3], ops[2], ops[5], ops[6]],
    [ops[0], ops[1], ops[5], ops[6], ops[2], ops[3], ops[4]],
  ]

  for (const permutation of permutations) {
    assert.deepEqual(replay(permutation), expected)
  }
  assert.deepEqual(
    liveShapes(expected).map((shape) => shape.id),
    ['a', 'b'],
  )
  assert.equal(maxClock(expected), 6)
})

test('cloneShape copies props and versions instead of sharing them', () => {
  const state = replay([create('s1', 1, 'alice', { x: 1 })])
  const clone = cloneShape(state.shapes.s1)
  clone.props.x = 99
  clone.v.x = { c: 99, r: 'clone' }
  assert.equal(state.shapes.s1.props.x, 1)
  assert.equal(state.shapes.s1.v.x?.c, 1)
})

test('fractional keys stay strictly ordered across repeated inserts', () => {
  const keys: string[] = []
  let last: string | null = null
  for (let i = 0; i < 200; i++) {
    last = keyBetween(last, null)
    keys.push(last)
  }
  for (let i = 1; i < keys.length; i++) {
    assert.ok(keys[i - 1] < keys[i], `${keys[i - 1]} < ${keys[i]}`)
  }

  let first = firstKey()
  for (let i = 0; i < 200; i++) {
    const next = keyBetween(null, first)
    assert.ok(next < first, `${next} < ${first}`)
    first = next
  }
})

test('inserting between neighbours is always possible', () => {
  let left = firstKey()
  let right = keyAfter(left)
  for (let i = 0; i < 200; i++) {
    const middle = keyBetween(left, right)
    assert.ok(left < middle && middle < right, `${left} < ${middle} < ${right}`)
    if (i % 2 === 0) left = middle
    else right = middle
  }

  assert.ok(keyBefore('V') < 'V')
  assert.ok(keyAfter('V') > 'V')
  assert.throws(() => keyBetween('V', 'V'), /out of order/)
  assert.throws(() => keyBetween('V', 'A'), /out of order/)
  assert.throws(() => keyBetween('!', null), /invalid lower key/)
})

test('z-order sorting is total and stable by id', () => {
  const a = { props: { z: 'V' } }
  const b = { props: { z: 'W' } }
  const c = { props: { z: 'V' } }
  assert.ok(compareZ(a, b) < 0)
  assert.ok(compareZ(b, a) > 0)
  assert.equal(compareZ(a, c), 0)

  const sorted = liveShapes(replay([create('z', 1, 'alice', { z: 'V' }), create('a', 1, 'bob', { z: 'V' })]))
  assert.deepEqual(
    sorted.map((shape) => shape.id),
    ['a', 'z'],
  )
})

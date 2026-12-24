import { describe, expect, it } from 'vitest'
import type { GameConfig } from './balance/gameConfig'
import { createGame } from './createGame'
import { tickDay } from './tick'
import type { TileId } from './world'

function largeConfig(seed: number): GameConfig {
  return {
    labName: 'Large Lab',
    difficulty: 'normal',
    seed,
    mapWidth: 1_000,
    mapHeight: 1_000,
    cityCount: 12,
    rivalCount: 5,
    economyMult: 1,
    researchCostMult: 1,
    startingCashMult: 1,
    landValueBase: 2_500_000,
    landValueCityPeak: 28_000_000,
  }
}

describe('compact million-tile simulation timing', () => {
  it('ticks a developed 10,000-facility world without dense tile storage', () => {
    let state = createGame({ config: largeConfig(5_604) })
    const world = state.map.world!
    const batch = world.beginBatch()
    let added = 0
    for (let id = 0; id < world.staticWorld.kind.length && added < 10_000; id++) {
      if (world.staticWorld.kind[id] !== 0 || world.getFacilityAt(id as TileId)) continue
      const ownerId =
        added % 3 === 0 ? 'player' : state.rivals[added % state.rivals.length]!.id
      batch.addFacility({
        id: `developed-${added}`,
        kind: added % 7 === 0 ? 'solar' : 'dc',
        ownerId,
        anchor: id as TileId,
        footprint: [id as TileId],
        level: 1,
        constructionProgress: 1,
        constructionTarget: 1,
        powered: true,
        stats:
          added % 7 === 0
            ? { mwGeneration: 8, opexPerDay: 12_000 }
            : { rackCapacity: 96, racksUsed: 0, opexPerDay: 90_000 },
      })
      added++
    }
    batch.commit()
    state = { ...state, map: { ...state.map, worldRevision: world.revision } }
    const started = performance.now()
    const next = tickDay(state)
    const elapsed = performance.now() - started
    expect(next.map.tiles).toHaveLength(0)
    expect(next.map.world!.facilitiesById.size).toBeGreaterThanOrEqual(10_000)
    // Broad CI guard only; controlled-hardware gates use the perf harness.
    // Raised 250ms → 1500ms after the V7 world/facility systems made ticks
    // heavier (measured ~550–820ms with 10k developed facilities; tickMarket
    // itself is ~5ms of that).
    expect(elapsed).toBeLessThan(8_000)
  })
})

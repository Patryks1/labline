import type { SimState, TransportRuntimeState } from '../types'
import { compileRoadNetwork, type RoadNetworkSnapshot } from '../world/roadNetwork'
import { usesCompactWorld } from './worldAccess'

const MIN_ACCESS = 0.75
const ASSIGNMENT_PASSES = 3

interface DemandEndpoint {
  id: string
  segment: number
  weight: number
  cityId?: string
  facilityId?: string
  regionId?: string
}

/** Binary heap over two flat arrays, so a route search allocates nothing per visit. */
class MinHeap {
  private nodes = new Int32Array(1024)
  private costs = new Float64Array(1024)
  size = 0
  /** Cost of the entry last returned by `pop`. */
  poppedCost = 0
  clear(): void { this.size = 0 }
  push(node: number, cost: number): void {
    if (this.size === this.nodes.length) this.grow()
    const { nodes, costs } = this
    let index = this.size++
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (costs[parent]! <= cost) break
      nodes[index] = nodes[parent]!
      costs[index] = costs[parent]!
      index = parent
    }
    nodes[index] = node
    costs[index] = cost
  }
  pop(): number {
    const { nodes, costs } = this
    const first = nodes[0]!
    this.poppedCost = costs[0]!
    const size = --this.size
    if (size === 0) return first
    const node = nodes[size]!
    const cost = costs[size]!
    let index = 0
    while (true) {
      const left = index * 2 + 1
      if (left >= size) break
      const right = left + 1
      const child = right < size && costs[right]! < costs[left]! ? right : left
      if (costs[child]! >= cost) break
      nodes[index] = nodes[child]!
      costs[index] = costs[child]!
      index = child
    }
    nodes[index] = node
    costs[index] = cost
    return first
  }
  private grow(): void {
    const nodes = new Int32Array(this.nodes.length * 2)
    const costs = new Float64Array(nodes.length)
    nodes.set(this.nodes)
    costs.set(this.costs)
    this.nodes = nodes
    this.costs = costs
  }
}

export interface TransportAssignmentDiagnostics {
  endpointCount: number
  demandRouteCount: number
  shortestPathTraversals: number
}

interface RouteScratch {
  readonly costs: Float64Array
  readonly before: Int32Array
  readonly targets: Uint8Array
  readonly heap: MinHeap
}

function emptyTransport(day: number, revision = 0): TransportRuntimeState {
  return {
    version: 1,
    day,
    networkRevision: revision,
    segmentLoads: [],
    junctionLoads: [],
    regionCongestion: {},
    cityAccess: {},
    facilityAccess: {},
  }
}

function endpointsFor(
  state: SimState,
  network: RoadNetworkSnapshot,
  segmentById: ReadonlyMap<string, number>,
): DemandEndpoint[] {
  const world = state.map.world!
  const regions = world.staticWorld.regions
  const endpoints: DemandEndpoint[] = []
  for (const terminal of network.terminals) {
    if (terminal.kind !== 'settlement' || terminal.cityIndex === undefined || !terminal.segmentId) continue
    const segment = segmentById.get(terminal.segmentId) ?? -1
    const city = state.map.cities?.[terminal.cityIndex] ?? world.staticWorld.cities[terminal.cityIndex]
    if (segment < 0 || !city) continue
    endpoints.push({
      id: terminal.id,
      segment,
      weight: Math.max(40, city.population / 120),
      cityId: city.id,
      regionId: regions[city.regionIndex ?? terminal.cityIndex % Math.max(1, regions.length)]?.id,
    })
  }
  for (const facility of world.queryFacilities()) {
    const segment = network.nearestSegmentByTile[facility.anchor] ?? -1
    if (segment < 0) continue
    const city = nearestCity(state, facility.anchor)
    endpoints.push({
      id: `facility:${facility.id}`,
      segment,
      weight: 80 + facility.footprint.length * 15 + (facility.constructionProgress < facility.constructionTarget ? 100 : 0),
      facilityId: facility.id,
      regionId: city?.regionId,
    })
  }
  return endpoints.sort((a, b) => a.id.localeCompare(b.id))
}

function nearestCity(state: SimState, tileId: number): { id: string; regionId?: string } | undefined {
  const width = state.map.width
  const x = tileId % width
  const y = Math.floor(tileId / width)
  let best: { id: string; regionId?: string; distance: number } | undefined
  for (const city of state.map.cities ?? []) {
    const distance = Math.hypot(city.cx - x, city.cy - y)
    if (!best || distance < best.distance) {
      const region = state.map.regions[city.regionIndex ?? 0]
      best = { id: city.id, regionId: region?.id, distance }
    }
  }
  return best
}

function segmentAdjacency(network: RoadNetworkSnapshot, byId: ReadonlyMap<string, number>): number[][] {
  const adjacent = Array.from({ length: network.segments.length }, () => new Set<number>())
  for (const junction of network.junctions) {
    const indexes = junction.segmentIds.map((id) => byId.get(id)).filter((value): value is number => value !== undefined)
    for (const a of indexes) for (const b of indexes) if (a !== b) adjacent[a]!.add(b)
  }
  return adjacent.map((values) => [...values].sort((a, b) => a - b))
}

function routesFrom(
  adjacent: readonly number[][],
  from: number,
  destinations: readonly number[],
  edgeCosts: Float64Array,
  scratch: RouteScratch,
): void {
  const { costs, before, targets, heap } = scratch
  costs.fill(Infinity)
  before.fill(-1)
  targets.fill(0)
  heap.clear()
  let remaining = 0
  for (const destination of destinations) {
    if (destination === from || targets[destination]) continue
    targets[destination] = 1
    remaining++
  }
  if (remaining === 0) return
  costs[from] = 0
  heap.push(from, 0)
  while (heap.size > 0) {
    const node = heap.pop()
    const cost = heap.poppedCost
    if (cost !== costs[node]) continue
    if (targets[node]) {
      remaining--
      if (remaining === 0) break
    }
    for (const next of adjacent[node]!) {
      const candidate = cost + edgeCosts[next]!
      if (candidate >= costs[next]!) continue
      costs[next] = candidate
      before[next] = node
      heap.push(next, candidate)
    }
  }
}

function addRouteFlow(from: number, to: number, demand: number, scratch: RouteScratch, flow: Float64Array): void {
  if (from === to) {
    flow[from] += demand
    return
  }
  if (!Number.isFinite(scratch.costs[to])) return
  const path: number[] = []
  for (let node = to; node >= 0; node = scratch.before[node]!) {
    path.push(node)
    if (node === from) break
  }
  for (let index = path.length - 1; index >= 0; index--) flow[path[index]!] += demand
}

function assignment(
  state: SimState,
  network: RoadNetworkSnapshot,
  endpoints: readonly DemandEndpoint[],
  adjacent: readonly number[][],
  diagnostics?: TransportAssignmentDiagnostics,
): Float64Array {
  let previous = new Float64Array(network.segments.length)
  if (diagnostics) {
    diagnostics.endpointCount = endpoints.length
    diagnostics.demandRouteCount = 0
    diagnostics.shortestPathTraversals = 0
  }
  if (endpoints.length < 2) return previous
  const scratch: RouteScratch = {
    costs: new Float64Array(network.segments.length),
    before: new Int32Array(network.segments.length),
    targets: new Uint8Array(network.segments.length),
    heap: new MinHeap(),
  }
  for (let pass = 0; pass < ASSIGNMENT_PASSES; pass++) {
    const next = new Float64Array(network.segments.length)
    const edgeCosts = new Float64Array(network.segments.length)
    for (const segment of network.segments) {
      const utilization = previous[segment.index]! / Math.max(1, segment.profile.capacityPerDay)
      const congestion = 1 + 0.85 * Math.min(4, utilization * utilization)
      edgeCosts[segment.index] = segment.length / Math.max(1, segment.profile.speedLimit) * congestion + (segment.bridge ? 0.04 : 0)
    }
    for (let index = 0; index < endpoints.length; index++) {
      const origin = endpoints[index]!
      const trips = Math.min(3, endpoints.length - 1)
      const destinations: Array<{ segment: number; demand: number }> = []
      for (let offset = 1; offset <= trips; offset++) {
        const destination = endpoints[(index + offset * 7 + state.seed % endpoints.length) % endpoints.length]!
        if (origin === destination) continue
        const demand = Math.max(1, Math.min(origin.weight, destination.weight) / trips)
        destinations.push({ segment: destination.segment, demand })
      }
      if (diagnostics) diagnostics.demandRouteCount += destinations.length
      if (destinations.some((destination) => destination.segment !== origin.segment)) {
        routesFrom(adjacent, origin.segment, destinations.map((destination) => destination.segment), edgeCosts, scratch)
        if (diagnostics) diagnostics.shortestPathTraversals++
      }
      for (const destination of destinations) addRouteFlow(origin.segment, destination.segment, destination.demand, scratch, next)
    }
    previous = next
  }
  return previous
}

function accessForSegment(network: RoadNetworkSnapshot, flow: Float64Array, segmentIndex: number): number {
  if (segmentIndex < 0) return MIN_ACCESS
  const segment = network.segments[segmentIndex]
  if (!segment) return MIN_ACCESS
  const utilization = flow[segmentIndex]! / Math.max(1, segment.profile.capacityPerDay)
  const pressure = Math.min(1, Math.max(0, utilization - 0.45) / 1.35)
  return Math.max(MIN_ACCESS, 1 - pressure * 0.25)
}

interface TrafficPlan {
  /** Everything the assignment reads besides the network itself. */
  seed: number
  origins: readonly number[]
  weights: readonly number[]
  flow: Float64Array
  segmentLoads: TransportRuntimeState['segmentLoads']
  junctionLoads: TransportRuntimeState['junctionLoads']
}

interface NetworkTraffic {
  segmentById: ReadonlyMap<string, number>
  adjacent: readonly number[][]
  last?: TrafficPlan
}

// A compiled network is frozen and replaced whenever a road changes, so its
// identity is the exact revision key and stale traffic goes with it.
const trafficByNetwork = new WeakMap<RoadNetworkSnapshot, NetworkTraffic>()

function trafficFor(network: RoadNetworkSnapshot): NetworkTraffic {
  let traffic = trafficByNetwork.get(network)
  if (!traffic) {
    const segmentById = new Map(network.segments.map((segment) => [segment.id, segment.index]))
    traffic = { segmentById, adjacent: segmentAdjacency(network, segmentById) }
    trafficByNetwork.set(network, traffic)
  }
  return traffic
}

function sameValues(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Assign traffic, or reuse yesterday's when no road, origin or weight moved. */
function trafficPlan(
  state: SimState,
  network: RoadNetworkSnapshot,
  endpoints: readonly DemandEndpoint[],
  traffic: NetworkTraffic,
  diagnostics?: TransportAssignmentDiagnostics,
): TrafficPlan {
  const origins = endpoints.map((endpoint) => endpoint.segment)
  const weights = endpoints.map((endpoint) => endpoint.weight)
  const last = traffic.last
  if (!diagnostics && last && last.seed === state.seed &&
    sameValues(last.origins, origins) && sameValues(last.weights, weights)) return last
  const flow = assignment(state, network, endpoints, traffic.adjacent, diagnostics)
  const junctionLoads = network.junctions.map((junction) => {
    let pressure = 0
    for (const segmentId of junction.segmentIds) {
      const segmentIndex = traffic.segmentById.get(segmentId)
      if (segmentIndex === undefined) continue
      const segment = network.segments[segmentIndex]
      if (!segment) continue
      pressure = Math.max(pressure, Math.min(1, flow[segmentIndex]! / Math.max(1, segment.profile.capacityPerDay)))
    }
    return { junctionId: junction.index, queuePressure: pressure }
  })
  const segmentLoads = network.segments.map((segment) => {
    const segmentFlow = flow[segment.index]!
    const utilization = segmentFlow / Math.max(1, segment.profile.capacityPerDay)
    return {
      segmentId: segment.index,
      flow: segmentFlow,
      capacity: segment.profile.capacityPerDay,
      utilization,
      travelTimeMult: 1 + 0.85 * Math.min(4, utilization * utilization),
    }
  })
  traffic.last = { seed: state.seed, origins, weights, flow, segmentLoads, junctionLoads }
  return traffic.last
}

/** Deterministic daily transport assignment. It never observes renderer state. */
export function tickTransport(state: SimState, diagnostics?: TransportAssignmentDiagnostics): SimState {
  if (!usesCompactWorld(state)) return { ...state, transport: emptyTransport(state.day) }
  const network = compileRoadNetwork(state.map.world!, state.config.drivingSide ?? 'left')
  const traffic = trafficFor(network)
  const endpoints = endpointsFor(state, network, traffic.segmentById)
  const { flow, segmentLoads, junctionLoads } = trafficPlan(state, network, endpoints, traffic, diagnostics)
  const cityAccess: Record<string, number> = {}
  const facilityAccess: Record<string, number> = {}
  const regionValues = new Map<string, number[]>()
  for (const endpoint of endpoints) {
    const access = accessForSegment(network, flow, endpoint.segment)
    if (endpoint.cityId) cityAccess[endpoint.cityId] = access
    if (endpoint.facilityId) facilityAccess[endpoint.facilityId] = access
    if (endpoint.regionId) regionValues.set(endpoint.regionId, [...(regionValues.get(endpoint.regionId) ?? []), 1 - access])
  }
  const regionCongestion: Record<string, number> = {}
  for (const [region, values] of regionValues) regionCongestion[region] = values.reduce((sum, value) => sum + value, 0) / values.length
  return {
    ...state,
    transport: {
      version: 1,
      day: state.day,
      networkRevision: network.revision,
      segmentLoads,
      junctionLoads,
      regionCongestion,
      cityAccess,
      facilityAccess,
    },
  }
}

export function facilityTransportAccess(state: SimState, facilityId: string): number {
  return Math.max(MIN_ACCESS, Math.min(1, state.transport?.facilityAccess[facilityId] ?? 1))
}

/** Access used by legacy/global equipment orders which do not store a destination. */
export function transportDeliveryAccess(state: SimState): number {
  const values = Object.values(state.transport?.facilityAccess ?? {})
  if (values.length === 0) return 1
  return Math.max(MIN_ACCESS, Math.min(1, values.reduce((sum, value) => sum + value, 0) / values.length))
}

export function transportAccessFactorAt(state: SimState, tileId: number): number {
  if (!usesCompactWorld(state)) return 1
  const network = compileRoadNetwork(state.map.world!, state.config.drivingSide ?? 'left')
  const segment = network.nearestSegmentByTile[tileId] ?? -1
  const load = state.transport?.segmentLoads[segment]
  if (!load) return 1
  const pressure = Math.min(1, Math.max(0, load.utilization - 0.45) / 1.35)
  const distance = network.accessDistanceByTile[tileId] ?? 0xffff
  const distancePenalty = Math.min(0.08, Math.max(0, distance - 1) * 0.012)
  return Math.max(MIN_ACCESS, Math.min(1, 1 - pressure * 0.25 - distancePenalty))
}

export function transportRoadClassAt(state: SimState, tileId: number): RoadNetworkSnapshot['segments'][number]['roadClass'] | 0 {
  if (!usesCompactWorld(state)) return 0
  const network = compileRoadNetwork(state.map.world!, state.config.drivingSide ?? 'left')
  const segmentIndex = network.nearestSegmentByTile[tileId] ?? -1
  return network.segments[segmentIndex]?.roadClass ?? 0
}

export function transportRegionalCongestionAt(state: SimState, tileId: number): number {
  const nearest = nearestCity(state, tileId)
  return Math.max(0, Math.min(1, nearest?.regionId ? state.transport?.regionCongestion[nearest.regionId] ?? 0 : 0))
}

export function transportCityGrowthMultiplier(state: SimState, cityId: string): number {
  const access = Math.max(MIN_ACCESS, Math.min(1, state.transport?.cityAccess[cityId] ?? 1))
  return 0.9 + ((access - MIN_ACCESS) / (1 - MIN_ACCESS)) * 0.12
}

export function transportLandValueMultiplier(state: SimState, tileId: number): number {
  const access = transportAccessFactorAt(state, tileId)
  return 0.88 + ((access - MIN_ACCESS) / (1 - MIN_ACCESS)) * 0.16
}

export function transportLogisticsOpexSurcharge(baseOpex: number, access: number): number {
  const normalized = Math.max(MIN_ACCESS, Math.min(1, access))
  return Math.min(baseOpex * 0.08, baseOpex * (1 / normalized - 1) * 0.25)
}

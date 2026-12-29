import {
  BoxGeometry, CylinderGeometry, OctahedronGeometry, OrthographicCamera, Vector3,
} from '/vendor/three.module.js'

const WIDTH = 720
const HEIGHT = 410
const DEFAULT_TILT = .68
const NODES = [
  ['memory', -279, -214, '#d8a1ff', '指令 · 记忆 · Skills'],
  ['context', -93, -214, '#9db5ff', '上下文编译'],
  ['model', 93, -214, '#ac99ff', '模型网关'],
  ['llm', 279, -214, '#e3a8fd', 'LLM · 模型端点'],
  ['control', -279, 0, '#a1c6e6', 'Control'],
  ['worker', -93, 0, '#76a6ff', 'Worker · Runtime'],
  ['guard', 93, 0, '#ffc158', '循环保护'],
  ['tools', 279, 0, '#73d7fa', '工具与权限'],
  ['redis', -279, 214, '#ff8074', 'Redis'],
  ['pg', -93, 214, '#48c7f5', 'PG · 账本'],
  ['objects', 93, 214, '#51ddb2', '对象存储'],
  ['sandbox', 279, 214, '#35d8c8', '沙箱 · envd'],
]
const BASE_EDGES = [
  ['memory', 'context'], ['context', 'worker'], ['context', 'model'], ['model', 'llm'],
  ['model', 'guard'], ['control', 'pg'], ['control', 'redis'], ['worker', 'guard'],
  ['worker', 'pg'], ['worker', 'objects'], ['guard', 'tools'], ['tools', 'sandbox'],
  ['worker', 'redis'],
]
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const point = (x, y) => ({x, y})
const mix = (a, b, t) => point(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)
const rect = (x, y, width, height) => ({left: x, top: y, right: x + width, bottom: y + height})
const contains = (r, p, pad = 0) => p.x >= r.left - pad && p.x <= r.right + pad &&
  p.y >= r.top - pad && p.y <= r.bottom + pad
const overlaps = (a, b) => a.left < b.right + 3 && a.right > b.left - 3 &&
  a.top < b.bottom + 3 && a.bottom > b.top - 3
const viewport = rect(7, 7, WIDTH - 14, HEIGHT - 14)
const idValue = id => typeof id === 'string' && id.length > 0

function shade(color, factor) {
  const rgb = Number.parseInt(color.slice(1), 16)
  return 'rgb(' + [16, 8, 0].map(shift => Math.min(255, Math.round((rgb >> shift & 255) * factor))).join(',') + ')'
}

// Bake the geometry once. Three's camera supplies the projection, and Canvas draws the shaded faces without WebGL.
function sculpture(id, color) {
  const pieces = []
  const stacked = ['pg', 'redis', 'memory', 'objects'].includes(id)
  function solid(geometry, tint, y, x = 0, z = 0, roll = 0) {
    geometry.rotateZ(roll).translate(x, y, z).rotateY(.68)
    const {position, normal} = geometry.attributes
    const vertices = Array.from({length: position.count}, (_, i) => new Vector3().fromBufferAttribute(position, i))
    const vertex = index => geometry.index ? geometry.index.getX(index) : index
    const faces = []
    for (let i = 0; i < (geometry.index?.count ?? position.count); i += 3) {
      const first = vertex(i)
      const light = .77 + .29 * normal.getY(first) + .12 * normal.getZ(first) - .29 * normal.getX(first)
      faces.push([first, vertex(i + 1), vertex(i + 2), shade(tint, light)])
    }
    pieces.push({vertices, faces, depthBias: stacked ? y * .01 : 0})
    geometry.dispose()
  }
  const box = (w, h, d, tint, y, x, z, roll) => solid(new BoxGeometry(w, h, d), tint, y, x, z, roll)
  const disk = (r, h, tint, y) => solid(new CylinderGeometry(r, r, h, 24), tint, y)
  box(53, 4, 53, '#263d5b', 1)
  box(50, 2, 50, color, 4)
  box(48, 3, 48, '#1f344f', 6)

  switch (id) {
    case 'pg':
      for (let i = 0; i < 3; i++) {
        disk(20, 10, color, 15 + i * 12)
        disk(20, 2, '#beefff', 20 + i * 12)
      }
      break
    case 'llm':
      for (const x of [-9, 9]) for (const z of [-9, 9]) {
        box(16, 14, 16, '#bd6df6', 16, x, z)
        box(16, 14, 16, color, 32, x, z)
      }
      break
    case 'tools':
    case 'context':
      for (let i = -1; i <= 1; i++) box(9, 32 - i * 4, 32, color, 22 - i * 2, i * 13, 0)
      break
    case 'guard':
      solid(new OctahedronGeometry(25), color, 31)
      disk(16, 2, '#ffdd8a', 8)
      break
    case 'worker':
    case 'model':
      box(41, 8, 41, color, 14)
      for (let i = -2; i <= 2; i++) for (const side of [-22, 22]) {
        box(4, 3, 6, '#c3d6ff', 12, i * 8, side)
        box(6, 3, 4, '#c3d6ff', 12, side, i * 8)
      }
      if (id === 'worker') {
        box(32, 19, 32, '#6490ff', 27)
        box(29, 3, 29, '#ccdeff', 38)
        box(19, 3, 19, '#5e89ef', 40)
      } else {
        for (const x of [-9, 9]) for (const z of [-9, 9]) box(16, 19, 16, color, 30, x, z)
      }
      break
    case 'memory':
    case 'redis':
      for (let i = 0; i < 3; i++) {
        box(38, 6, 34, color, 12 + i * 10)
        box(37, 1, 33, id === 'redis' ? '#ffafa2' : '#f8d9ff', 15 + i * 10)
      }
      if (id === 'redis') disk(6, 1, '#ffe0d4', 37)
      break
    case 'sandbox':
      box(37, 33, 33, color, 25)
      box(31, 22, 1, '#142d42', 25, 0, 17)
      box(8, 2, 1, '#b2ffed', 27, -8, 18, -.6)
      box(8, 2, 1, '#b2ffed', 23, -8, 18, .6)
      box(10, 2, 1, '#b2ffed', 20, 5, 18)
      break
    case 'control':
    case 'objects':
      box(39, 26, 36, color, 22)
      box(43, 6, 40, '#9ef6dc', 37)
      box(8, 8, 2, '#1d7068', 31, 0, 19)
      break
    default:
      box(37, 29, 37, color, 23)
      box(30, 3, 30, '#d9e8ff', 38)
  }
  return pieces
}

function trimStart(points, bounds) {
  const outside = points.findIndex(p => !contains(bounds, p, 4))
  if (outside <= 0) return outside === 0 ? points : []
  const a = points[outside - 1]
  const b = points[outside]
  const dx = b.x - a.x
  const dy = b.y - a.y
  const x = dx ? ((dx > 0 ? bounds.right + 4 : bounds.left - 4) - a.x) / dx : Infinity
  const y = dy ? ((dy > 0 ? bounds.bottom + 4 : bounds.top - 4) - a.y) / dy : Infinity
  return [mix(a, b, Math.min(x, y)), ...points.slice(outside)]
}

function wireRoute(from, to, nodes, lane, used) {
  const a = from.center
  const b = to.center
  const loop = from === to
  const distance = Math.hypot(b.x - a.x, b.y - a.y)
  const direction = from.id < to.id ? 1 : -1
  const nx = loop ? 0 : direction * (a.y - b.y) / distance
  const ny = loop ? 0 : direction * (b.x - a.x) / distance
  const obstacles = nodes.filter(node => node !== from && node !== to)
  const options = loop ? [0, 1, 2, 3] : [0, 45, -45, 83, -83, 125, -125, 170, -170]
  let best = []
  let bestScore = Infinity
  let bestLane = lane

  for (const offset of options) {
    const bend = lane + offset
    const radius = 70 + Math.floor(lane / 4) * 18
    const angle = (lane + offset) * Math.PI / 2
    const ux = Math.cos(angle)
    const uy = Math.sin(angle)
    const points = Array.from({length: 33}, (_, i) => {
      const t = i / 32
      if (loop) {
        const out = 3 * t * (1 - t) * radius
        const across = out * (1 - 2 * t) * 1.85
        return point(a.x + ux * across + uy * out, a.y + uy * across - ux * out)
      }
      const middle = mix(a, b, t)
      const shift = 4 * t * (1 - t) * bend
      return point(middle.x + nx * shift, middle.y + ny * shift)
    })
    const route = trimStart(trimStart(points, from.bounds).reverse(), to.bounds).reverse()
    if (route.length < 2) continue
    let score = (loop ? offset : Math.abs(offset)) * .015
    if (!loop) for (const other of used) score += Math.max(0, 19 - Math.abs(bend - other)) * 2
    for (const p of route) {
      if (!contains(viewport, p)) score += 12
      for (const node of obstacles) if (contains(node.bounds, p, 5)) score += 3
    }
    if (score < bestScore) {
      best = route
      bestScore = score
      bestLane = bend
    }
    if (score === 0) break
  }
  used.push(bestLane)
  return best
}

function sampleRoute(route, fraction) {
  const index = (route.length - 1) * fraction
  const start = Math.min(Math.floor(index), route.length - 2)
  const a = route[start]
  const b = route[start + 1]
  return {...mix(a, b, index - start), angle: Math.atan2(b.y - a.y, b.x - a.x)}
}

function lineDistance(p, route) {
  let distance = Infinity
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]
    const b = route[i]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lengthSquared = dx * dx + dy * dy
    const t = lengthSquared ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared, 0, 1) : 0
    distance = Math.min(distance, Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t))
  }
  return distance
}

function fitText(ctx, value, maxWidth) {
  if (ctx.measureText(value).width <= maxWidth) return value
  const letters = Array.from(value)
  let end = Math.min(letters.length, 48)
  while (end > 0 && ctx.measureText(letters.slice(0, end).join('') + '…').width > maxWidth) end--
  return letters.slice(0, end).join('') + '…'
}

function touchesRoute(bounds, route) {
  return route.some((b, i) => {
    if (!i) return false
    const a = route[i - 1]
    return Math.min(a.x, b.x) < bounds.right && Math.max(a.x, b.x) > bounds.left &&
      Math.min(a.y, b.y) < bounds.bottom && Math.max(a.y, b.y) > bounds.top
  })
}

function placeBadge(ctx, wire, blockers, height, wires) {
  const prefix = String(wire.index + 1)
  const label = wire.short ? prefix + ' ' + fitText(ctx, wire.short, 119 - ctx.measureText(prefix).width) : prefix
  for (const text of new Set([label, prefix])) {
    const width = ctx.measureText(text).width + 14
    let fallback
    for (const offset of [0, 12, 25, 42, 62, 85, 112]) {
      if (fallback && offset > 42) return fallback
      for (const t of [.49, .32, .68, .17, .83]) {
        const p = sampleRoute(wire.route, t)
        const gap = height / 2 * Math.abs(Math.cos(p.angle)) + width / 2 * Math.abs(Math.sin(p.angle)) + 5
        for (const side of [-1, 1]) {
          const x = p.x - Math.sin(p.angle) * (gap + offset) * side
          const y = p.y + Math.cos(p.angle) * (gap + offset) * side
          const bounds = rect(x - width / 2, y - height / 2, width, height)
          if (!contains(viewport, point(bounds.left, bounds.top)) ||
              !contains(viewport, point(bounds.right, bounds.bottom)) ||
              blockers.some(blocker => overlaps(bounds, blocker))) continue
          const badge = {bounds, text}
          if (!wires.some(other => other !== wire && touchesRoute(bounds, other.route))) return badge
          fallback ??= badge
        }
      }
    }
    if (fallback) return fallback
  }

  // A crowded corridor can still use nearby free space for its clickable number.
  const width = ctx.measureText(prefix).width + 14
  const middle = sampleRoute(wire.route, .5)
  let best
  let bestDistance = Infinity
  for (let y = viewport.top; y + height <= viewport.bottom; y += height / 2 + 3) {
    for (let x = viewport.left; x + width <= viewport.right; x += width / 2 + 3) {
      const distance = Math.hypot(x + width / 2 - middle.x, y + height / 2 - middle.y)
      if (distance >= bestDistance) continue
      const bounds = rect(x, y, width, height)
      if (!blockers.some(blocker => overlaps(bounds, blocker))) {
        best = {bounds, text: prefix}
        bestDistance = distance
      }
    }
  }
  return best
}

function pill(ctx, bounds, text, color, fill, ink) {
  ctx.beginPath()
  ctx.roundRect(bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top, 5)
  ctx.fillStyle = fill
  ctx.fill()
  ctx.strokeStyle = color
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = ink
  ctx.fillText(text, (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2)
}

function stroke(ctx, points, color, width) {
  ctx.beginPath()
  ctx.moveTo(points[0].x, points[0].y)
  for (const p of points.slice(1)) ctx.lineTo(p.x, p.y)
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.stroke()
}

export function stage(canvas, choose, pickWire, labels = {}) {
  const doc = canvas.ownerDocument
  const win = doc.defaultView
  const ctx = canvas.getContext('2d')
  const layer = doc.createElement('canvas')
  const g = layer.getContext('2d')
  const camera = new OrthographicCamera(-WIDTH / 2, WIDTH / 2, HEIGHT / 2, -HEIGHT / 2, 1, 4000)
  const vector = new Vector3()
  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)')
  const geometries = new Map(NODES.map(([id, , , color]) => [id, sculpture(id, color)]))
  const extraColor = '#8ebce7'
  const style = new Map()
  let selected = 'guard'
  let paths = []
  let active = -1
  let yaw = 0
  let tilt = DEFAULT_TILT
  let nodes = []
  let wires = []
  let animatedWire
  let badges = []
  let drag
  let frame = null
  let previousPacket
  let density
  let visible = true
  let destroyed = false

  function setStyle(key, value) {
    if (!style.has(key)) style.set(key, canvas.style[key])
    canvas.style[key] = value
  }
  if (!canvas.style.width) setStyle('width', '100%')
  if (!canvas.style.height) setStyle('height', 'auto')
  if (!canvas.style.aspectRatio) setStyle('aspectRatio', WIDTH + ' / ' + HEIGHT)
  setStyle('touchAction', 'none')
  setStyle('cursor', 'grab')

  function project(x, y, z) {
    vector.set(x, y, z).project(camera)
    return {x: (1 + vector.x) * WIDTH / 2, y: (1 - vector.y) * HEIGHT / 2, depth: vector.z}
  }

  function plot(definition, labelSize) {
    const [id, x, z, color, name] = definition
    const center = project(x, 0, z)
    const faces = []
    const body = rect(center.x, center.y, 0, 0)
    const geometry = geometries.get(id) ?? geometries.get(null)
    for (const {vertices, faces: pieceFaces, depthBias} of geometry) {
      const points = vertices.map(v => project(v.x + x, v.y, v.z + z))
      for (const p of points) {
        body.left = Math.min(body.left, p.x)
        body.right = Math.max(body.right, p.x)
        body.top = Math.min(body.top, p.y)
        body.bottom = Math.max(body.bottom, p.y)
      }
      for (const [i, j, k, tint] of pieceFaces) {
        const a = points[i]
        const b = points[j]
        const c = points[k]
        if ((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y) < 0) {
          faces.push({a, b, c, tint, depth: (a.depth + b.depth + c.depth) / 3 - depthBias})
        }
      }
    }
    const label = fitText(g, String(Object.hasOwn(labels, id) ? labels[id] ?? name : name), 146 * camera.zoom)
    const width = g.measureText(label).width + 18 * camera.zoom
    const plaque = rect(center.x - width / 2, Math.max(center.y + 21 * camera.zoom, body.bottom + 2),
      width, labelSize + 9 * camera.zoom)
    const bounds = {
      left: Math.min(body.left, plaque.left), right: Math.max(body.right, plaque.right),
      top: body.top, bottom: plaque.bottom,
    }
    faces.sort((a, b) => b.depth - a.depth)
    return {id, center, color, faces, body, label, plaque, bounds}
  }

  function layoutNodes(scale) {
    const known = new Set(NODES.map(([id]) => id))
    const extras = new Set()
    for (const id of [selected, ...paths.flatMap(({a, b}) => [a, b])]) {
      if (idValue(id) && !known.has(id)) extras.add(id)
    }
    if (extras.size && !geometries.has(null)) geometries.set(null, sculpture(null, extraColor))
    const columns = Math.max(4, Math.ceil(Math.sqrt(extras.size * 1.5)))
    const definitions = [...NODES, ...Array.from(extras, (id, i) => {
      const columnsInRow = Math.min(columns, extras.size - Math.floor(i / columns) * columns)
      return [id, (i % columns - (columnsInRow - 1) / 2) * 186, (2 + Math.floor(i / columns)) * 214, extraColor, id]
    })]
    const targetZ = extras.size ? (Math.ceil(extras.size / columns) * 214) / 2 : 0
    const radius = Math.max(1000, targetZ * 3)
    camera.position.set(Math.sin(yaw) * radius * Math.cos(tilt), radius * Math.sin(tilt),
      targetZ + Math.cos(yaw) * radius * Math.cos(tilt))
    camera.far = radius * 4
    camera.lookAt(0, 0, targetZ)
    camera.zoom = 1
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    for (const [, x, z] of definitions) {
      const p = project(x, 0, z)
      camera.zoom = Math.min(camera.zoom, 282 / Math.max(1, Math.abs(p.x - WIDTH / 2)),
        146 / Math.max(1, Math.abs(p.y - HEIGHT / 2)))
    }
    camera.updateProjectionMatrix()

    const labelSize = Math.max(13.5, Math.min(19, 8.5 / scale)) * camera.zoom
    g.font = '600 ' + labelSize + 'px system-ui, sans-serif'
    nodes = definitions.map(definition => plot(definition, labelSize)).sort((a, b) => b.center.depth - a.center.depth)
    return {definitions, targetZ, labelSize}
  }

  function paintNode(node) {
    const {id, center: {x, y}, color, faces, plaque, label} = node
    const on = selected === id
    const radius = (on ? 66 : 44) * camera.zoom
    const glow = g.createRadialGradient(x, y, 0, x, y, radius)
    glow.addColorStop(0, color + (on ? '99' : '44'))
    glow.addColorStop(1, color + '00')
    g.fillStyle = glow
    g.fillRect(x - radius, y - radius, radius * 2, radius * 2)
    if (on) {
      g.beginPath()
      g.ellipse(x, y, 48 * camera.zoom, 29 * camera.zoom, 0, 0, 2 * Math.PI)
      g.strokeStyle = color
      g.lineWidth = 1.8
      g.stroke()
    }
    for (const {a, b, c, tint} of faces) {
      g.beginPath()
      g.moveTo(a.x, a.y)
      g.lineTo(b.x, b.y)
      g.lineTo(c.x, c.y)
      g.closePath()
      g.lineWidth = .75
      g.fillStyle = g.strokeStyle = tint
      g.fill()
      g.stroke()
    }
    pill(g, plaque, label, on ? color : '#344862', on ? color : '#12233a', on ? '#0d1a2b' : '#e1ebfa')
  }

  function layoutWires(byId) {
    const pairs = new Map()
    for (const {a, b, index, short} of paths) {
      const key = JSON.stringify(a < b ? [a, b] : [b, a])
      if (!pairs.has(key)) pairs.set(key, [])
      pairs.get(key).push({from: byId.get(a), to: byId.get(b), index, short})
    }
    wires = []
    for (const pair of pairs.values()) {
      const used = []
      pair.forEach(({from, to, index, short}, i) => {
        const lane = from === to ? i : (i - (pair.length - 1) / 2) * Math.min(22, 240 / pair.length)
        const route = wireRoute(from, to, nodes, lane, used)
        if (route.length < 2) return
        const arrow = [.59, .42, .76, .25].map(t => sampleRoute(route, t))
          .find(p => !nodes.some(node => contains(node.bounds, p, 7)))
        wires.push({index, short, route, color: to.color, arrow})
      })
    }
    wires.sort((a, b) => Number(a.index === active) - Number(b.index === active) || a.index - b.index)
    animatedWire = active < 0 ? undefined : wires.find(wire => wire.index === active)
    return pairs
  }

  function paintWire({index, route, color, arrow}) {
    const on = index === active
    g.shadowColor = color
    g.shadowBlur = on ? 13 : 6
    stroke(g, route, color, on ? 3.4 : 1.8)
    g.shadowBlur = 0
    if (!arrow) return
    g.save()
    g.translate(arrow.x, arrow.y)
    g.rotate(arrow.angle)
    g.beginPath()
    g.moveTo(6, 0)
    g.lineTo(-5, 4)
    g.lineTo(-5, -4)
    g.closePath()
    g.fillStyle = color
    g.fill()
    g.restore()
  }

  function paintBadges(fontSize) {
    const height = fontSize + 8
    g.font = '700 ' + fontSize + 'px system-ui, sans-serif'
    const blockers = nodes.map(node => node.bounds)
    for (const {arrow} of wires) if (arrow) blockers.push(rect(arrow.x - 7, arrow.y - 6, 14, 12))
    badges = []
    for (const wire of [...wires].reverse()) {
      const badge = placeBadge(g, wire, blockers, height, wires)
      if (!badge) continue
      const {bounds, text} = badge
      const on = wire.index === active
      blockers.push(bounds)
      badges.push({index: wire.index, bounds})
      pill(g, bounds, text, wire.color, on ? wire.color : '#0a162b', on ? '#0c1424' : '#fff')
    }
  }

  function refresh() {
    if (destroyed) return
    const box = canvas.getBoundingClientRect()
    const scale = Math.min(box.width / WIDTH, box.height / HEIGHT)
    if (scale <= 0) {
      stop()
      return
    }
    const ratio = scale * Math.min(3, win.devicePixelRatio || 1)
    const width = Math.max(1, Math.round(WIDTH * ratio))
    const height = Math.max(1, Math.round(HEIGHT * ratio))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    if (layer.width !== width || layer.height !== height) {
      layer.width = width
      layer.height = height
    }
    g.setTransform(width / WIDTH, 0, 0, height / HEIGHT, 0, 0)
    g.fillStyle = '#0b1425'
    g.fillRect(0, 0, WIDTH, HEIGHT)
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.lineJoin = g.lineCap = 'round'

    const {definitions, targetZ, labelSize} = layoutNodes(scale)
    const grid = Math.max(600, ...definitions.map(([, x, z]) => Math.max(Math.abs(x), Math.abs(z - targetZ)) + 130))
    const spacing = 32 * Math.max(1, Math.ceil(grid / 800))
    for (let i = -grid; i <= grid; i += spacing) {
      stroke(g, [project(i, -2, targetZ - grid), project(i, -2, targetZ + grid)], '#17283e', .8)
      stroke(g, [project(-grid, -2, i + targetZ), project(grid, -2, i + targetZ)], '#17283e', .8)
    }
    const byId = new Map(nodes.map(node => [node.id, node]))
    const involvedPairs = layoutWires(byId)
    for (const [a, b] of BASE_EDGES) {
      if (!involvedPairs.has(JSON.stringify(a < b ? [a, b] : [b, a]))) {
        stroke(g, [byId.get(a).center, byId.get(b).center], '#30435f', 1.3)
      }
    }
    wires.forEach(paintWire)
    g.font = '600 ' + labelSize + 'px system-ui, sans-serif'
    nodes.forEach(paintNode)
    paintBadges(Math.max(11.5, Math.min(17, 8 / scale)))

    ctx.drawImage(layer, 0, 0)
    previousPacket = undefined
    syncAnimation()
  }

  function canAnimate() {
    return !destroyed && animatedWire && !reduced.matches && visible && !doc.hidden && canvas.isConnected
  }
  function erasePacket() {
    if (!previousPacket) return
    const {x, y} = previousPacket
    const margin = Math.ceil(14 * canvas.width / WIDTH + 10)
    const left = Math.max(0, Math.floor(x - margin))
    const top = Math.max(0, Math.floor(y - margin))
    const width = Math.min(canvas.width - left, margin * 2 + 2)
    const height = Math.min(canvas.height - top, margin * 2 + 2)
    ctx.drawImage(layer, left, top, width, height, left, top, width, height)
    previousPacket = undefined
  }
  function animate(now) {
    frame = null
    erasePacket()
    if (!canAnimate()) return
    const p = sampleRoute(animatedWire.route, .07 + (now % 1450) / 1450 * .86)
    if (contains(viewport, p) && !nodes.some(node => contains(node.bounds, p, 5)) &&
        !badges.some(badge => contains(badge.bounds, p, 5))) {
      const x = p.x * canvas.width / WIDTH
      const y = p.y * canvas.height / HEIGHT
      ctx.beginPath()
      ctx.arc(x, y, 3.4 * canvas.width / WIDTH, 0, 2 * Math.PI)
      ctx.shadowColor = animatedWire.color
      ctx.shadowBlur = 9
      ctx.fillStyle = '#fff'
      ctx.fill()
      ctx.shadowBlur = 0
      previousPacket = point(x, y)
    }
    frame = win.requestAnimationFrame(animate)
  }
  function stop() {
    if (frame !== null) win.cancelAnimationFrame(frame)
    frame = null
    erasePacket()
  }
  function syncAnimation() {
    if (!canAnimate()) stop()
    else if (frame === null) frame = win.requestAnimationFrame(animate)
  }

  function hit(event) {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    const p = point((event.clientX - box.left) * WIDTH / box.width, (event.clientY - box.top) * HEIGHT / box.height)
    const touch = event.pointerType === 'touch'
    const badge = badges.find(({bounds}) => contains(bounds, p))
    if (badge) return {index: badge.index}
    const node = nodes.findLast(({body, plaque}) => contains(body, p, 3) || contains(plaque, p, 2))
    if (node) return {id: node.id}
    let nearest
    let distance = clamp((touch ? 10 : 6) * WIDTH / box.width, 5, 16)
    for (const wire of wires) {
      const candidate = lineDistance(p, wire.route)
      if (candidate <= distance) {
        distance = candidate
        nearest = {index: wire.index}
      }
    }
    return nearest
  }

  function pointerDown(event) {
    if (drag || event.button !== 0) return
    drag = {id: event.pointerId, x: event.clientX, y: event.clientY, yaw, tilt, moved: false}
    canvas.setPointerCapture(event.pointerId)
    canvas.style.cursor = 'grabbing'
  }
  function pointerMove(event) {
    if (!drag) {
      canvas.style.cursor = hit(event) ? 'pointer' : 'grab'
      return
    }
    if (drag.id !== event.pointerId) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    drag.moved = true
    const speed = 2.15 / Math.max(canvas.getBoundingClientRect().width, 280)
    const nextYaw = clamp(drag.yaw + dx * speed, -.18, .18)
    const nextTilt = clamp(drag.tilt + dy * speed, .56, .76)
    if (nextYaw === yaw && nextTilt === tilt) return
    yaw = nextYaw
    tilt = nextTilt
    refresh()
  }
  function clearDrag() {
    const previous = drag
    drag = undefined
    if (previous && canvas.hasPointerCapture(previous.id)) canvas.releasePointerCapture(previous.id)
    canvas.style.cursor = 'grab'
  }
  function pointerUp(event) {
    if (drag?.id !== event.pointerId) return
    const selection = !drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5 && hit(event)
    clearDrag()
    if (selection?.index !== undefined) pickWire(selection.index)
    else if (selection?.id) choose(selection.id)
  }
  function pointerCancel(event) {
    if (drag?.id === event.pointerId) clearDrag()
  }
  const pointerEvents = {
    pointerdown: pointerDown, pointermove: pointerMove, pointerup: pointerUp,
    pointercancel: pointerCancel, lostpointercapture: pointerCancel,
  }
  function watchDensity() {
    if (destroyed) return
    density?.removeEventListener('change', watchDensity)
    density = win.matchMedia('(resolution: ' + (win.devicePixelRatio || 1) + 'dppx)')
    density.addEventListener('change', watchDensity)
    refresh()
  }

  for (const [event, handler] of Object.entries(pointerEvents)) canvas.addEventListener(event, handler)
  reduced.addEventListener('change', syncAnimation)
  doc.addEventListener('visibilitychange', syncAnimation)
  const resize = new win.ResizeObserver(refresh)
  resize.observe(canvas)
  const intersection = new win.IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    syncAnimation()
  })
  intersection.observe(canvas)
  watchDensity()

  return {
    draw(id, nextPaths = [], index = -1) {
      if (destroyed) return
      selected = id
      active = index
      paths = []
      nextPaths.forEach((path, index) => {
        if (idValue(path?.a) && idValue(path?.b)) {
          paths.push({a: path.a, b: path.b, short: String(path.short ?? ''), index})
        }
      })
      refresh()
    },
    reset() {
      if (destroyed) return
      clearDrag()
      yaw = 0
      tilt = DEFAULT_TILT
      refresh()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      stop()
      resize.disconnect()
      intersection.disconnect()
      reduced.removeEventListener('change', syncAnimation)
      density.removeEventListener('change', watchDensity)
      doc.removeEventListener('visibilitychange', syncAnimation)
      for (const [event, handler] of Object.entries(pointerEvents)) canvas.removeEventListener(event, handler)
      clearDrag()
      for (const [key, value] of style) canvas.style[key] = value
      layer.width = layer.height = 0
      paths = nodes = wires = badges = []
      animatedWire = undefined
      geometries.clear()
    },
  }
}
